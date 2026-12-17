## Purpose

Defines which jobs of the `CI Pipeline & Security` workflow run for a given change, so that a pull request runs the integration jobs its changed paths can plausibly affect instead of the whole matrix every time, without ever letting an unclassified or high-risk change that starts a workflow run skip a job it needs. The guarantees cover every change that starts a run; a change confined to path-ignored files starts no run and is outside them, which is why markdown that drives runtime behaviour must start a run before selection is enforced. It covers job selection, the full-run triggers, the report of what was selected and why, the shadow-then-enforce rollout and the aggregate result of a run. It does not change what any test asserts.

## ADDED Requirements

### Requirement: Selection is computed from the changed paths of the change
For a pull request, the workflow SHALL compute the set of changed paths as the files the pull request introduces relative to its base branch, including both the old and the new path of a renamed or moved file, and SHALL derive the set of integration jobs to run from those paths and from a rules file kept in the repository. The selection SHALL be a pure function of the changed paths, the rules file, the matrix definition and the trigger context, so that the same inputs always give the same selection.

#### Scenario: Same paths, same selection
- **WHEN** the selection is computed twice from the same changed paths, the same rules file and the same matrix definition
- **THEN** both computations select exactly the same set of jobs

#### Scenario: A renamed file counts under both paths
- **WHEN** a pull request moves a file from a path whose rule selects the full matrix to a path whose rule selects a smaller group
- **THEN** the selection is the full matrix

### Requirement: A path that no rule matches selects the full matrix
Every changed path SHALL be classified by the rules file. A path that no rule matches, and a path whose rule names a job that is not in the matrix definition, SHALL select the full matrix for that run.

#### Scenario: Unmatched path
- **WHEN** a pull request changes a path that no rule matches, together with paths that match narrow rules
- **THEN** the selection is the full matrix of integration jobs

#### Scenario: Rule names an unknown job
- **WHEN** a rule names a job that is absent from the matrix definition
- **THEN** the unit test for the rules file fails and the selection for any path under that rule is the full matrix

### Requirement: Paths that already skip the pipeline keep skipping it
A pull request or push whose changed paths all match the workflow's path-ignore list SHALL NOT start the workflow. At the time the selection is introduced the list is Markdown files, `docs/`, `changelog.d/`, `openspec/`, `examples/knowledgebase/` and `.dot-agent-deck.toml`; the requirement that follows removes runtime-driving Markdown from it before selection is enforced. In a pull request that also changes other paths, the ignored paths SHALL contribute no jobs and SHALL NOT widen the selection, except that a path an explicit rule classifies SHALL be classified by that rule even when it matches the ignore list; the prompt files under `prompts/`, which the application loads at runtime, are such paths.

#### Scenario: Prompt file next to a test file
- **WHEN** a pull request changes `prompts/intent-resolution.md` and one test file that maps to a single integration job
- **THEN** the selection includes the jobs that the `prompts/` rule names, not only the test file's job

#### Scenario: Documentation-only pull request
- **WHEN** every changed path of a pull request is in the path-ignore list
- **THEN** the workflow does not run and no check from it is reported

#### Scenario: Ignored paths next to one narrow change
- **WHEN** a pull request changes one test file that maps to a single integration job plus a changelog fragment and an OpenSpec file
- **THEN** the selection is that single integration job plus the always-run jobs

### Requirement: The guarantees apply to changes that start a run
The fail-safe behaviours of this capability (the full matrix for an unclassified path, for a high-risk path and for any selector error, the `ci:full` label and the variable overrides, the selection report and the gate result) SHALL apply to every change that starts a workflow run. A change confined to files in the path-ignore list starts no run and is outside those guarantees.

#### Scenario: A change that starts no run cannot be selected or forced
- **WHEN** every changed path of a pull request is in the path-ignore list
- **THEN** no run starts, so no selection, report, `ci:full` override or gate result exists for that pull request

### Requirement: Markdown that drives runtime behaviour starts the pipeline before selection is enforced
Before the selection mode is set to `enforce`, a change that touches only Markdown files whose content drives runtime behaviour SHALL start the workflow, and the selector SHALL classify those files by an explicit rule. Those files are the files under `prompts/` (including partials) and `shared-prompts/`, and any other Markdown file that the application reads at runtime or that the integration tests ingest, as audited and listed in the design. Until that prerequisite is met, the remedy for such a change is to start the full pipeline with `workflow_dispatch` on the branch, which the `ci:full` label cannot replace because it is read inside a run.

#### Scenario: Prompt-only change starts the pipeline
- **WHEN** the prerequisite is met and a pull request changes only `prompts/knowledge-rerank.md`
- **THEN** the workflow starts and the selection includes the jobs that the `prompts/` rule names, including both AI-provider-driven jobs

#### Scenario: Documentation and OpenSpec files still start nothing
- **WHEN** a pull request changes only files under `docs/`, `changelog.d/` and `openspec/`
- **THEN** the workflow does not start

#### Scenario: Enforcement waits for the prerequisite
- **WHEN** a change that sets the selection mode to `enforce` is proposed while a pull request changing only a file under `prompts/` starts no workflow run
- **THEN** that change is not accepted until such a pull request starts the workflow

#### Scenario: Interim manual run
- **WHEN** the prerequisite is not yet met and a branch changes only a file under `prompts/`
- **THEN** a maintainer starts the full pipeline for the branch with `workflow_dispatch`

### Requirement: A change confined to the integration test harness selects only the harness group
A pull request whose changed paths are all in the integration test harness (the test runner script, its infrastructure profiles, the cluster definition and teardown script, and the infrastructure test files) SHALL select the harness group, defined as one integration job per distinct cluster bring-up profile, and SHALL NOT select the AI-provider-driven integration jobs unless the change also touches a path that selects them.

#### Scenario: Harness-only change
- **WHEN** a pull request changes only the integration test runner script
- **THEN** the selected integration jobs are the harness group and neither `intent-resolution` nor `intent-edge-cases` is selected

#### Scenario: Harness change plus a prompt-driven source change
- **WHEN** a pull request changes the integration test runner script and a source file whose rule selects the AI-provider-driven jobs
- **THEN** the selection is the union of the harness group and the AI-provider-driven jobs

### Requirement: Changes to the pipeline, its selector or shared build inputs select the full matrix
A change to any workflow file, to the selector, to the rules file, to the matrix definition, to the dependency manifest or lockfile, to the container build files, to the Helm charts, to `packages/agentic-tools/` or to a test helper shared by every integration job SHALL select the full matrix.

#### Scenario: Workflow change
- **WHEN** a pull request changes any file under `.github/workflows/`
- **THEN** the selection is the full matrix of integration jobs

#### Scenario: Selector or rules change
- **WHEN** a pull request changes the selector, the rules file or the matrix definition
- **THEN** the selection is the full matrix of integration jobs

#### Scenario: Dependency or container change
- **WHEN** a pull request changes `package.json`, `package-lock.json`, the `Dockerfile` or a file under `charts/`
- **THEN** the selection is the full matrix of integration jobs

### Requirement: Some triggers always run the full matrix
A push to `main`, a manual dispatch, a scheduled run, a pull request carrying the `ci:full` label and a run made while the repository variable that forces a full run is set SHALL each run the full matrix regardless of changed paths. The pipeline SHALL include a scheduled run of the full matrix against `main`.

#### Scenario: Push to main
- **WHEN** a commit is pushed to `main` and its changed paths are not all path-ignored
- **THEN** the selection is the full matrix of integration jobs

#### Scenario: Manual dispatch
- **WHEN** the workflow is started with `workflow_dispatch`
- **THEN** the selection is the full matrix of integration jobs

#### Scenario: Scheduled run
- **WHEN** the scheduled run of the workflow starts on `main`
- **THEN** the selection is the full matrix of integration jobs

#### Scenario: Full-run label
- **WHEN** a pull request carries the `ci:full` label and a run starts or restarts
- **THEN** the selection is the full matrix of integration jobs, whatever its changed paths

#### Scenario: Force variable
- **WHEN** the repository variable that forces a full run is set and any run starts
- **THEN** the selection is the full matrix of integration jobs

### Requirement: A change that touches source never selects an empty integration set
A change to a path under `src/`, `packages/`, `charts/` or `migrations/`, or to a container or dependency file, SHALL select at least one integration job. If the rules would select none for such a change, the selection SHALL fall back to the full matrix.

#### Scenario: Source change whose rules select nothing
- **WHEN** a pull request changes a source path and the rules for every changed path select no integration job
- **THEN** the selection is the full matrix of integration jobs, not an empty set

#### Scenario: Test-only change with no integration job
- **WHEN** a pull request changes only unit test files and no integration job maps to them
- **THEN** the selected integration set is empty and the always-run jobs still run

### Requirement: The cheap jobs always run
The build job (lint, build, unit tests, image build), the integration test coverage audit and the dependency security analysis SHALL run for every run of the workflow, whatever the selection.

#### Scenario: Narrow selection
- **WHEN** the selection contains one integration job
- **THEN** the build, coverage audit and security analysis jobs still run

### Requirement: Every selection is reported with its reasons
Each run SHALL record, in the run's job summary, the selection mode, the selected and the skipped jobs, and for every changed path the rule that classified it, so that a reviewer can see why a job was or was not run.

#### Scenario: Report lists reasons
- **WHEN** a run completes the selection step
- **THEN** the job summary lists the mode, the selected jobs, the skipped jobs and one line per changed path with its matching rule, or marks the path as unmatched

### Requirement: Shadow mode reports the selection without enforcing it
While the selection mode is `shadow`, which is the default when the mode is not set, every integration job in the matrix SHALL run, and the report SHALL state which jobs enforcement would have skipped. Only when the mode is `enforce` SHALL jobs outside the selection be skipped.

#### Scenario: Shadow run
- **WHEN** the mode is `shadow` and the rules select one integration job
- **THEN** all integration jobs run and the report lists the other jobs as would-have-been-skipped

#### Scenario: Enforced run
- **WHEN** the mode is `enforce` and the rules select one integration job
- **THEN** only that integration job and the always-run jobs run

#### Scenario: Mode unset
- **WHEN** the mode is not configured
- **THEN** the run behaves as `shadow`

### Requirement: A failure of the selection step falls back to the full matrix
If the changed paths cannot be computed, the rules file cannot be read or is invalid, or the selector exits with an error, the workflow SHALL run the full matrix and SHALL report the cause in the job summary. It SHALL NOT skip jobs because the selection could not be computed.

#### Scenario: Diff cannot be computed
- **WHEN** the selector cannot obtain the changed paths
- **THEN** the full matrix runs and the report states that the selection fell back to full

#### Scenario: Malformed rules file
- **WHEN** the rules file is not valid
- **THEN** the full matrix runs and the report states that the rules were rejected

### Requirement: A final gate job gives one result for the whole run
The workflow SHALL end with a job that runs unless the run is cancelled and that decides the result of the run with a small pure decision function of the results of the other jobs and of the selection context (the selection mode, the number of integration jobs the rules selected, whether source paths changed, and whether secrets are available). The gate SHALL fail if the selection step, the build, the coverage audit or the security analysis did not succeed, or if the integration job failed or was cancelled. The gate SHALL also fail if the integration job was skipped while secrets are available and the integration job was expected to run, which means: always in `shadow` mode, because shadow mode runs the full matrix whatever the selection, and in `enforce` mode when the number of selected integration jobs is greater than zero or source paths changed. A skipped integration job that was expected to run is a wiring error and SHALL NOT pass silently. A selection count that cannot be read SHALL be treated as greater than zero, a secrets flag that is not explicitly `false` SHALL be treated as available, and a mode that is not explicitly `enforce` SHALL be treated as `shadow`. The gate SHALL pass when every job that ran succeeded and the jobs that did not run were skipped for a legitimate reason: in `enforce` mode, no integration job selected and no source path changed; in either mode, secrets unavailable to a fork pull request; or an integration job that the selection does not include. The integration job that is allowed to fail without failing the run today (`version`) SHALL keep that status.

#### Scenario: Selected job fails
- **WHEN** a selected integration job fails
- **THEN** the gate job fails

#### Scenario: Selected job is cancelled
- **WHEN** a selected job is cancelled by something other than a newer run of the same ref
- **THEN** the gate job fails

#### Scenario: Skipped by selection
- **WHEN** every selected job succeeds and the other integration jobs are not included in the selection
- **THEN** the gate job succeeds

#### Scenario: Empty selection with no source change in enforce mode
- **WHEN** the mode is `enforce`, the selection contains no integration job, no source path changed, and the integration job is skipped
- **THEN** the gate job succeeds

#### Scenario: In shadow mode a skipped matrix fails even for an empty selection
- **WHEN** the mode is `shadow`, the selection contains no integration job, no source path changed, secrets are available, and the integration job result is `skipped`
- **THEN** the gate job fails, because shadow mode emits the full matrix and it was expected to run

#### Scenario: A wiring error that skips the whole integration matrix fails the gate
- **WHEN** secrets are available, the integration job result is `skipped` (for example because of a wrong condition or a wrong output name in the workflow), and either the mode is `shadow` or the mode is `enforce` and the number of selected integration jobs is greater than zero or source paths changed
- **THEN** the gate job fails

#### Scenario: An unreadable selection count fails closed
- **WHEN** the number of selected integration jobs cannot be read, secrets are available, and the integration job result is `skipped`
- **THEN** the gate job fails

#### Scenario: Fork pull request without secrets
- **WHEN** the integration jobs are skipped because secrets are unavailable, in `shadow` or `enforce` mode
- **THEN** the gate job does not fail because of that skip

#### Scenario: Non-blocking job fails
- **WHEN** the `version` job fails and every other selected job succeeds
- **THEN** the gate job succeeds, as the run does today

### Requirement: The matrix definition has one source and the coverage audit still guards it
The list of integration jobs and the test-file stems each runs SHALL be defined once, in a form read by the workflow, by the selector and by the integration test coverage audit. Adding or removing an integration test file or a job SHALL keep failing the audit when a test file is claimed by no job and no documented exclusion.

#### Scenario: Orphaned test file
- **WHEN** an integration test file is claimed by no local batch, no matrix job and no documented exclusion
- **THEN** the coverage audit fails and lists the file

#### Scenario: Job added to the matrix
- **WHEN** a job is added to the matrix definition
- **THEN** the workflow, the selector and the audit all see it without a second edit to a copy of the list

### Requirement: A selection that skipped a job can be undone without a code change
A maintainer SHALL be able to force the full matrix for a single pull request by labelling it `ci:full`, and for every run of the repository by setting one repository variable, without changing any file.

#### Scenario: Label forces full for one pull request
- **WHEN** a maintainer adds `ci:full` to a pull request whose enforced selection skipped a job
- **THEN** the next run of that pull request runs the full matrix

#### Scenario: Variable forces full for everyone
- **WHEN** a maintainer sets the repository variable that forces a full run
- **THEN** the next run of every pull request runs the full matrix
