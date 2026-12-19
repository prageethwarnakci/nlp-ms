# ci-failure-diagnostics Specification

## Purpose
Defines what a failed integration run in CI must leave behind so a one-off failure can be explained after the job is gone: the nlp-ms pod log the cluster still retains, as a downloadable artifact with a record of what it does and does not cover, without changing the job log, the transient-failure rerun decision or the job's verdict.

## Requirements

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

### Requirement: The artifact is kept for seven days
The pod-log artifact SHALL be retained for 7 days and no longer.

#### Scenario: Retention
- **WHEN** the artifact is uploaded
- **THEN** it expires 7 days after the upload

### Requirement: The job-log dump and the rerun decision are unchanged
The runner's existing dump of the last 500 lines of the nlp-ms pod log into the job log SHALL stay as it is, and the transient-failure rerun decision SHALL keep reading only the job's own run log (`./tmp/integration-full.log`). Every command the capture runs (`kubectl` and every helper it uses) SHALL have its standard output and standard error redirected to a private file outside that log's input, a failure of any of them SHALL NOT abort the runner, (the single exception: the command that creates the capture's private working directory runs before any private file exists, so its diagnostic is discarded rather than shown), and the capture SHALL print to the runner's output only a fixed one-line status that contains no pod-log text and no `kubectl` output, so a failure the rerun step did not treat as a known AI-provider-transient one before is not treated as one now.

#### Scenario: A transient signature only in the early part of the pod log
- **WHEN** a test fails for a reason unrelated to the AI provider and the strings `Error during investigation`, `API error:` or `sampling error` appear only in pod log lines older than the last 500
- **THEN** the rerun step reports no known transient signature and does not re-run the file, exactly as before this change

#### Scenario: The capture itself meets a signature string
- **WHEN** the pod log contains `Error during investigation` and `kubectl logs` writes `API error:` to its own error stream during the capture
- **THEN** the artifact files hold that text, and neither the runner's combined output nor `./tmp/integration-full.log` contains it

#### Scenario: The working directory cannot be created
- **WHEN** the command that creates the capture's private working directory fails and writes `API error:` to its error stream
- **THEN** the runner's output shows only the fixed status line saying no staging directory was available, nothing reaches `./tmp/integration-full.log`, and the run's exit status is unchanged

#### Scenario: A helper command fails
- **WHEN** a helper the capture uses (the credential screen, the move into the upload directory, the creation of its working directory) fails and writes a diagnostic
- **THEN** the capture still returns success, the runner's output shows only the fixed status line, no diagnostic or signature string reaches the combined output or `./tmp/integration-full.log`, and the run's exit status is unchanged

#### Scenario: The metadata query meets a signature string
- **WHEN** the `kubectl` call that lists the pods writes `API error:` to its error stream during the capture
- **THEN** neither the runner's combined output nor `./tmp/integration-full.log` contains it, and the runner's output shows only the fixed status line

#### Scenario: The 500-line tail is still printed
- **WHEN** a run fails
- **THEN** the job log still shows the last 500 pod log lines with their pod prefix, in the same place as before

### Requirement: Capturing and uploading the log never change the job's verdict
The capture SHALL NOT change the run's exit status or the test failures it reports, SHALL give up on any call to the cluster that takes longer than 60 seconds, and the upload step SHALL NOT fail the job. If the pod log cannot be read, or the upload fails, the job's result SHALL be the result it would have had without them, and the loss of the artifact SHALL be visible as a warning in the job.

#### Scenario: The pod log cannot be read
- **WHEN** a test run fails and `kubectl logs` fails
- **THEN** the runner prints that the full pod log could not be captured, exits with the failing run's original status, and uploads the metadata record and the captured error text

#### Scenario: The cluster does not answer
- **WHEN** a test run fails and `kubectl` does not answer within the capture's time limit of 60 seconds per call
- **THEN** the capture gives up, prints that the full pod log was not captured, and the run exits with its original status after at most about two minutes of capture time

#### Scenario: The upload fails after the rerun passed
- **WHEN** the initial run failed, the rerun passed, and the artifact upload then fails
- **THEN** the job still passes and shows a warning that the pod-log artifact was not uploaded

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
