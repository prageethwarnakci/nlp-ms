# ci-job-dependencies Specification

## Purpose
Defines what each job of the CI workflow waits for and what the final report reads, so that the integration jobs start as soon as the Docker images exist, no test is skipped, and a job that did not report can never be read as a pass. It covers CI workflow behavior only, not product behavior.

## Requirements

### Requirement: Integration jobs wait only for the image build and the coverage audit
Every `integration-test` job SHALL start as soon as the job that builds and uploads the Docker images (`images`) and the integration-test coverage audit have succeeded. It SHALL NOT wait for the job that runs lint, the type-checks and the unit tests (`build`). The job that runs lint, the type-checks and the unit tests SHALL still run in every workflow run that runs the integration jobs, and its result SHALL still count in the run's reported result.

#### Scenario: An integration job does not wait for the unit tests
- **WHEN** the image build and the coverage audit have succeeded and the unit tests are still running
- **THEN** the integration jobs start without waiting for the unit tests

#### Scenario: The unit tests still run when the integration jobs run
- **WHEN** a workflow run starts the integration jobs
- **THEN** the job that runs lint, the type-checks and the unit tests runs in the same workflow run

#### Scenario: A failed image build starts no integration job
- **WHEN** the image build job fails
- **THEN** no integration job starts, and the run's reported result is a failure

#### Scenario: No test is removed by the change of dependency
- **WHEN** a workflow run completes after this change
- **THEN** every integration job and every test file that ran before the change runs, with the same names, and none is skipped because of what it waits for

### Requirement: The integration jobs run only when the secrets are available
The image build job SHALL report whether the secrets the integration tests need are available, and every `integration-test` job SHALL run if and only if they are. When they are not available (a pull request from a fork), no integration job SHALL run, the images SHALL NOT be uploaded, and the run's log SHALL carry a notice that the integration tests were skipped for that reason.

#### Scenario: The secrets are available
- **WHEN** the image build job finds the AI provider key
- **THEN** it uploads the images and the integration jobs run

#### Scenario: A fork pull request runs no integration job
- **WHEN** the image build job does not find the AI provider key
- **THEN** no integration job runs, no images are uploaded, and the log carries the notice that the integration tests were skipped because the secrets are not available

### Requirement: The disk cleanup does not delay the work that does not need the space
In each integration job in which the removal of the preinstalled toolchains that frees disk space runs (see the next requirement), it SHALL run while the job installs its dependencies and downloads the images, and the job SHALL wait for the removal to finish before it runs the step that creates the cluster. The removal SHALL stay best effort: a path that does not exist SHALL NOT fail the job.

#### Scenario: The cleanup overlaps the setup
- **WHEN** an integration job installs its dependencies and downloads the images
- **THEN** the cleanup is running at the same time, and no step before the installation waits for it

#### Scenario: The cluster is created only after the cleanup finished
- **WHEN** the step that runs the integration tests starts
- **THEN** the cleanup has finished, and a cleanup that has not finished makes the job wait for it

#### Scenario: A missing path does not fail the job
- **WHEN** one of the paths to remove does not exist on the runner image
- **THEN** the cleanup still finishes and the job continues

### Requirement: The disk cleanup runs only when the runner needs the space
Each integration job SHALL read the free space on `/` before the removal of the preinstalled toolchains, and SHALL run the removal only when that free space is below a threshold, or when it cannot be read as a number (a `df` that fails counts as unreadable even if it printed a number first), or when the threshold is not a usable whole number. The threshold SHALL be a whole number of gigabytes of at most six digits held in one named value of the workflow, and the free space SHALL be compared in whole gigabytes, rounded down. At or above the threshold the job SHALL log one line that names the free space and the threshold, SHALL remove nothing and SHALL NOT wait for a removal. The paths the removal covers SHALL NOT change.

#### Scenario: The runner has enough free space
- **WHEN** a job starts on a runner whose free space on `/` is at least the threshold
- **THEN** the job logs one line `skipped: N GB free, threshold M GB`, removes nothing, and the step that waits for the cleanup returns at once

#### Scenario: The free space is exactly the threshold
- **WHEN** the free space on `/`, in whole gigabytes, equals the threshold
- **THEN** the removal is skipped

#### Scenario: The runner has less free space than the threshold
- **WHEN** the free space on `/` is below the threshold
- **THEN** the removal runs, and the job waits for it as the previous requirement says

#### Scenario: The free space cannot be read
- **WHEN** `df` fails (also after printing a number), or prints anything that is not a number
- **THEN** the removal runs and the job waits for it, as if the runner had too little space

#### Scenario: The threshold is not a usable whole number
- **WHEN** the threshold value is empty, negative, a fraction, a word, or longer than six digits
- **THEN** the removal runs, and the job's log carries a warning that names the value

#### Scenario: A skipped removal does not weaken the wait
- **WHEN** the removal was skipped
- **THEN** the step that waits for the cleanup still fails the job after its ceiling if no marker exists, and returns at once when the marker is there

### Requirement: Every integration job records its disk use, also when a test failed
Each integration job SHALL sample the space used on `/` from before the step that runs the integration tests until the job ends, and its last step SHALL run whether or not an earlier step failed or the job was cancelled, stop the sampling and print the disk usage of `/`, the filesystem that holds Docker's data root, the disk usage of Docker and the highest sampled use. The last step SHALL NOT change the result of the job, and neither step SHALL print a secret or the environment.

#### Scenario: A test fails
- **WHEN** the integration step fails and the re-run step fails or is skipped
- **THEN** the last step still runs and prints the figures

#### Scenario: A job passes
- **WHEN** the integration step passes
- **THEN** the last step prints the highest sampled use, which can be higher than the usage it prints for the end of the job when the runner script deletes the test cluster and the two test images after a passing run

#### Scenario: The recording itself fails
- **WHEN** `df` or `docker` fails, or no sample was written
- **THEN** the last step says so where it can, and the job's result is the one the earlier steps decided

### Requirement: The final report waits for every job and carries one result per job
The job that reports the run's result to the source repository SHALL wait for every other job of the workflow, the image build job included, and SHALL receive each job's result separately. The reported state SHALL be success only when every job's result is success, failure when any job's result is failure, and an error otherwise (a job cancelled, skipped, not reported, or reported with a word the report does not know).

#### Scenario: A failed image build fails the report
- **WHEN** the image build job fails
- **THEN** the reported state is a failure, whatever the other jobs report

#### Scenario: A failed unit test fails the report though the integration jobs pass
- **WHEN** the job that runs the unit tests fails and every integration job passes
- **THEN** the reported state is a failure

#### Scenario: A job that did not report cannot hide
- **WHEN** one job's result is missing or empty
- **THEN** the reported state is not a success, and the other jobs' results do not make up for it

#### Scenario: Every job succeeded
- **WHEN** every job's result is success
- **THEN** the reported state is a success
