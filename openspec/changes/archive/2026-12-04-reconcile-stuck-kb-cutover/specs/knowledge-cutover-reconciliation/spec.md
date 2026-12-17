## ADDED Requirements

### Requirement: A uri with several active versions converges to its highest complete version
The reconciler SHALL make a `uri` whose non-retired chunks span two or more versions converge to exactly one active version: the **winner**, the highest version that is complete and has at least one chunk that is not retired. It SHALL decide from a fresh read of the `uri` taken immediately before it writes, not from the read that found the `uri`. If no version of the `uri` is both complete and has a non-retired chunk, the reconciler SHALL change nothing for that `uri`. A `uri` whose non-retired chunks all belong to one version SHALL NOT be written to, including a `uri` that was rolled back so that its active version is older than versions that exist only as retired.

#### Scenario: A stuck cutover is completed
- **WHEN** a `uri` has a complete active version 1 and a complete active version 2 because the cutover that should have retired version 1 failed
- **THEN** every active chunk of version 1 is set to `retired`, version 2 is left as it was, and the `uri` has exactly one active version

#### Scenario: The highest complete version wins whichever is lower
- **WHEN** a `uri` has complete active versions 1, 2 and 3
- **THEN** versions 1 and 2 are retired and version 3 is the only active version

#### Scenario: A rolled-back uri is not undone
- **WHEN** a `uri` has a complete active version 1 and a complete version 2 whose chunks are all retired, because it was rolled back
- **THEN** the reconciler writes nothing for the `uri` and version 2 stays retired

#### Scenario: No complete version means no change
- **WHEN** the only active version of a `uri` is incomplete (its first ingest was stopped part-way)
- **THEN** no chunk is retired, so the `uri` does not lose its only active chunks, and the result says there was no complete version

### Requirement: Complete means the definition the ingest cutover uses
A version SHALL be complete when the number of distinct chunk indexes stored for it equals its `totalChunks` (the largest `totalChunks` among its chunks) and those indexes are the integers `0` to `totalChunks - 1`, counting chunks of every lifecycle state. The reconciler and the ingest cutover SHALL use the same function for this, so that one definition exists. A version with no chunk index missing but with a `totalChunks` of zero, a missing or non-integer index, or an index outside the range SHALL NOT be complete.

#### Scenario: A version with every chunk is complete
- **WHEN** a version has chunk indexes 0, 1 and 2 and every chunk says `totalChunks` is 3
- **THEN** it is complete, whether its chunks are active, retired or a mix

#### Scenario: A version with a missing chunk is not complete
- **WHEN** a version has chunk indexes 0 and 2 and `totalChunks` is 3
- **THEN** it is not complete

#### Scenario: Out-of-range and repeated indexes do not make a version complete
- **WHEN** a version has chunk indexes 0, 1 and 5 with `totalChunks` 3, or a chunk repeated at index 0 with `totalChunks` 2
- **THEN** it is not complete

#### Scenario: The ingest cutover and the reconciler agree
- **WHEN** the same chunks are judged by the ingest cutover's superseding-version check and by the reconciler
- **THEN** both treat exactly the same versions as complete

### Requirement: A version that may still be written is never retired and an incomplete version never wins
The reconciler SHALL NOT retire any chunk of a version that is incomplete and possibly still being written, wherever that version stands relative to the winner, and SHALL NOT make an incomplete version the winner. An incomplete version SHALL be treated as possibly still being written unless its newest `ingestedAt` is strictly more than the grace period in the past; the grace period is `KNOWLEDGE_RECONCILE_GRACE_SECONDS` (3600 when unset or not a finite number greater than zero). A version with no `ingestedAt`, or none that parses as a date, SHALL be treated as possibly still being written. A complete version SHALL NOT be treated as possibly still being written. An incomplete version that is not possibly still being written (a writer that died) SHALL be retired when it is not the winner and a winner exists.

#### Scenario: A concurrent claimer is not disturbed
- **WHEN** a writer has claimed version 2 and stored some of its chunks, its `ingestedAt` is recent, and version 1 is complete and active
- **THEN** the reconciler retires nothing, and when the writer finishes its ingest it succeeds and version 2 is the only active version

#### Scenario: An incomplete version does not win
- **WHEN** a `uri` has a complete active version 1 and an incomplete active version 2 with more chunks stored than version 1 has
- **THEN** version 1 is the winner, whatever the age of version 2

#### Scenario: A dead writer's partial version is retired after the grace period
- **WHEN** a `uri` has a complete active version 1 and an incomplete active version 2 whose `ingestedAt` is more than the grace period in the past
- **THEN** the active chunks of version 2 are retired and version 1 is the only active version

#### Scenario: The grace boundary is not stale
- **WHEN** an incomplete version's `ingestedAt` is exactly the grace period in the past
- **THEN** it is still treated as possibly being written and nothing is retired

#### Scenario: An unknown age is never stale
- **WHEN** an incomplete version has no `ingestedAt` or one that is not a date
- **THEN** it is treated as possibly being written and nothing is retired

#### Scenario: A lower incomplete version that may be written is left to retire itself
- **WHEN** a complete active version 3 exists, an incomplete version 2 is recent, and version 1 is complete and active
- **THEN** version 1 is retired, version 2 is left alone, and version 3 is the winner

### Requirement: The reconciler only retires
The reconciler SHALL change a chunk only by setting its `lifecycleState` to `retired`, with the same operation the ingest cutover uses. It SHALL NOT delete any point, SHALL NOT set any chunk to `active`, SHALL NOT write a chunk that was already retired when it was last read, SHALL NOT write any chunk of the winner, and SHALL NOT change any field of a chunk other than `lifecycleState`.

#### Scenario: Nothing is deleted or activated
- **WHEN** the reconciler converges a `uri`
- **THEN** no point is deleted, no write sets a chunk `active`, no retired chunk is written, no chunk of the winner is written, and every written chunk keeps its content and the rest of its payload

### Requirement: The reconciler is idempotent and safe to run twice at once
Reconciling a `uri` that is already converged SHALL write nothing. Two reconciliations of the same `uri` that overlap in time, including two that have both read the `uri` before either has written, SHALL end in the same state as one, and neither SHALL fail because of the other. A reconciliation SHALL NOT depend on a lifecycle flip made by another reconciliation or by an ingest cutover running at the same time.

#### Scenario: A second run writes nothing
- **WHEN** a `uri` has been converged and the reconciler runs again
- **THEN** the second run makes no write and reports the `uri` as unchanged

#### Scenario: Two reconciliations that both read first
- **WHEN** two reconciliations of one stuck `uri` have both read it before either writes
- **THEN** the `uri` ends with exactly one active version, the winner's chunks were never written, and no write set a chunk `active` or deleted a point

#### Scenario: A reconciliation beside an ingest cutover
- **WHEN** a reconciliation retires the lower active chunks of a `uri` while the ingest that wrote the winner performs its own cutover on the same chunks
- **THEN** the `uri` ends with one active version and both finish without error

### Requirement: A rollback or another cutover beside a reconciliation is not undone by it
The reconciler SHALL leave a `uri` alone when its winner already has a retired chunk (a rollback in flight, or one that stopped half way), reporting it skipped with a warning. It SHALL retire the chunks of a `uri` one at a time and, right before writing each chunk, read the `uri` again and plan again from that read: it SHALL stop, writing nothing more, when the winner is no longer the same or has a retired chunk, SHALL skip a chunk that is no longer to be retired, and SHALL write a chunk from the fresh payload. When a run has written at least one chunk and every chunk of the `uri` is then retired, it SHALL log an error with the `requestId` and the `uri` and report the `uri` failed, and it SHALL NOT repair that state by setting any chunk `active`. This is not an atomic guarantee: the one round trip between the last re-check and the write remains.

#### Scenario: A rollback that completes after the reconciler's read
- **WHEN** a `uri` has two active complete versions, the reconciler has read it, a rollback to the older version completes, and the reconciler then continues
- **THEN** the reconciler re-reads the `uri`, sees that its winner changed, makes no write, reports the `uri` skipped as changed concurrently, and the rolled-back version stays active

#### Scenario: A rollback that stopped half way
- **WHEN** the highest complete version of a `uri` has some chunks retired and others active, beside an older active version
- **THEN** the reconciler retires nothing, reports the `uri` skipped as winner partly retired, and logs a warning with the `requestId`, the `uri` and the winner

#### Scenario: A chunk someone else already retired
- **WHEN** another reconciliation or an ingest cutover retires a chunk that this reconciliation planned to retire, before this one writes it
- **THEN** this reconciliation does not write that chunk and still retires the others

#### Scenario: No active chunk is left
- **WHEN** a rollback lands between the reconciler's last re-check and its write, and the write leaves every chunk of the `uri` retired
- **THEN** the reconciler logs an error with the `requestId` and the `uri`, reports the `uri` failed, sets no chunk `active`, deletes no point, and the data is still stored

### Requirement: A failure of the reconciler is contained, logged and never fails an ingest
Reconciling one `uri` SHALL NOT throw: a failed read, an unexpected error, or a chunk that could not be retired SHALL be logged with the `requestId` and the `uri` and returned as a failed result, and the sweep SHALL continue with the next `uri`. A read of a `uri` that returned as many points as the read limit, or any read that cannot be trusted, SHALL cause that `uri` to be skipped with a warning, and a skip SHALL NOT retire anything. The ingest path SHALL NOT call the reconciler, so no failure of the reconciler can turn a successful ingest into an error or delay it.

#### Scenario: A failed retire is logged and retried by the next run
- **WHEN** some chunks of a lower version cannot be set to `retired`
- **THEN** a warning with the `requestId`, `uri`, winner and the number of chunks not retired is logged, the result is failed, the other chunks are still retired, and the next run retires the rest

#### Scenario: A failed read of one uri does not stop the sweep
- **WHEN** the fresh read of one suspect `uri` fails and another suspect `uri` is stuck
- **THEN** an error with the `requestId` and the failed `uri` is logged, and the other `uri` is converged

#### Scenario: A capped read is skipped
- **WHEN** the fresh read of a `uri` returns as many points as the read limit
- **THEN** the `uri` is skipped with a warning, nothing is retired, and the result is skipped, not failed

#### Scenario: The ingest cannot reach the reconciler
- **WHEN** the ingest source is read
- **THEN** it does not import the reconciler

### Requirement: The sweep finds the uris that need reconciling and reports what it did
A sweep SHALL read the knowledge base's chunks whose `lifecycleState` is not `retired` (a chunk with no `lifecycleState` is active), group them by `uri`, and reconcile each `uri` whose non-retired chunks span two or more versions, and no other. A missing knowledge-base collection SHALL be an empty knowledge base and a success. If the read returns as many chunks as its limit (default 10000) the sweep SHALL log a warning and report that the scan was truncated. The sweep SHALL fail only when that read fails. It SHALL return a summary with the number of uris scanned, suspects, converged, unchanged, skipped and failed, the number of chunks retired, and whether the scan was truncated and whether it was a dry run.

#### Scenario: Only suspect uris are reconciled
- **WHEN** the knowledge base holds one healthy `uri` (one non-retired version) and one stuck `uri` (two)
- **THEN** only the stuck `uri` is read again and written, and the summary counts one converged

#### Scenario: The scan excludes retired chunks
- **WHEN** the sweep reads the knowledge base
- **THEN** its filter excludes chunks whose `lifecycleState` is `retired` and does not exclude chunks that have no `lifecycleState`

#### Scenario: A missing collection is a clean no-op
- **WHEN** the knowledge-base collection does not exist
- **THEN** the sweep succeeds with zero uris and writes nothing

#### Scenario: A failed scan fails the sweep
- **WHEN** the scan read fails because Qdrant or the plugin is unavailable
- **THEN** the sweep fails with that error and writes nothing

#### Scenario: A full page is reported as truncated
- **WHEN** the scan returns as many chunks as its limit
- **THEN** a warning is logged, the summary says the scan was truncated, and the `uri`s that were seen are still reconciled

### Requirement: A dry run reports the plan and writes nothing
When `KNOWLEDGE_RECONCILE_DRY_RUN` is `true`, the sweep SHALL read and plan exactly as in a normal run, SHALL log for each `uri` which versions it would retire and how many chunks, and SHALL NOT write any chunk. Any other value, or no value, SHALL be a normal run.

#### Scenario: A dry run writes nothing
- **WHEN** the sweep runs with `KNOWLEDGE_RECONCILE_DRY_RUN=true` over a stuck `uri`
- **THEN** no `vector_store` or `vector_delete` call is made, the result lists the chunks it would retire, and the `uri` is still stuck

### Requirement: The sweep runs as a CronJob that the chart enables by default
The chart SHALL render one CronJob of the server image that runs the reconcile worker on the schedule `knowledgeReconcile.schedule` (default `*/15 * * * *`), with `concurrencyPolicy: Forbid`, `restartPolicy: Never`, no mounted service-account token, the agentic-tools plugin URL in `NLP_MS_PLUGINS_CONFIG`, `KNOWLEDGE_RECONCILE_GRACE_SECONDS` from `knowledgeReconcile.graceSeconds` (default 3600) and `KNOWLEDGE_RECONCILE_DRY_RUN` from `knowledgeReconcile.dryRun` (default false). It SHALL render only when `knowledgeReconcile.enabled` is true (the default) and the `agentic-tools` plugin is enabled. The worker SHALL print one JSON summary line and SHALL exit with status 1 when the scan fails or any `uri` failed, and 0 otherwise. This change SHALL NOT change any REST path or request body, any MCP tool schema, or any plugin tool.

#### Scenario: The default install renders the CronJob
- **WHEN** the chart is rendered with default values
- **THEN** it contains one CronJob for the reconcile worker with the default schedule, `concurrencyPolicy: Forbid`, the worker command, the plugin URL, the grace period and the dry-run flag

#### Scenario: The CronJob can be turned off
- **WHEN** `knowledgeReconcile.enabled` is false, or the `agentic-tools` plugin is disabled
- **THEN** no reconcile CronJob is rendered

#### Scenario: The values reach the worker
- **WHEN** `knowledgeReconcile.schedule`, `graceSeconds` and `dryRun` are set
- **THEN** the CronJob carries that schedule and the matching environment variables

#### Scenario: A failed sweep is visible
- **WHEN** a uri failed or the scan failed
- **THEN** the worker has printed its summary line and exits with status 1, and a truncated scan or a skipped uri alone exits 0

#### Scenario: Unusable settings fall back
- **WHEN** `KNOWLEDGE_RECONCILE_GRACE_SECONDS` is not a finite number greater than zero
- **THEN** the grace period is 3600 seconds
