## ADDED Requirements

### Requirement: A failed integration run also leaves the logs of the knowledge-ingest Job pods as a CI artifact
When an `integration-test` matrix job's initial test run fails, the job SHALL also upload, as a
workflow artifact named `kb-ingest-job-logs-<matrix entry>-attempt-<run attempt>`, the log of every
knowledge-ingest Job pod the cluster still has at the moment the failure was handled (the pods
labelled `component=knowledge-ingestion` in namespace `nlp-ms`), each line with its pod name and
its timestamp, together with a metadata record listing each pod with its Job and phase and the
number of log lines captured, and with any error text the capture itself met. The metadata record
SHALL say that a Job and its pod are deleted 300 seconds after the Job finishes, so ingests that
finished earlier are not included, and SHALL say so when no pod was found. Every file SHALL be
checked for the CI credential values exactly as the requirement "Every file of the artifact is
checked for CI credentials before it is published" states for the pod-log artifact, with the same
check. The capture SHALL print to the runner's output only one fixed status line with no log text,
SHALL give up on any call to the cluster after 60 seconds, SHALL NOT change the run's exit status,
and the upload SHALL NOT fail the job; a failed upload SHALL be visible as a warning. The artifact
SHALL be kept 7 days. A job whose initial run passed SHALL upload no such artifact.

#### Scenario: Two overlapping ingests ran shortly before the failure
- **WHEN** a test run fails less than 300 seconds after two knowledge-ingest Jobs finished
- **THEN** the artifact holds both Jobs' pod logs with their pod names and timestamps, and the
  metadata record lists both pods with their Jobs and phases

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
