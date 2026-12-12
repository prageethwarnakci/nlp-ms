## MODIFIED Requirements

### Requirement: A dry run reports the plan and writes nothing
When `KNOWLEDGE_RECONCILE_DRY_RUN` is `true`, the sweep SHALL read and plan exactly as in a normal run, SHALL log for each `uri` which versions it would retire and how many chunks, and SHALL NOT write any chunk. Any other value, or no value, SHALL be a normal run.

A `uri` that a dry run would retire down to its winner SHALL have the status `would-converge`, and SHALL NOT have the status `converged`: `converged` SHALL mean only that a run wrote the retires. Every other `uri` SHALL get the status and `reason` a normal run gives it before it writes anything (`unchanged`, `skipped` or `failed`). The summary of every run SHALL carry a `wouldConverge` count of the `uri`s with the status `would-converge`, beside the counts it already has, whose keys and meaning in a normal run SHALL NOT change: in a dry run `converged` and `chunksRetired` SHALL be zero, and in a normal run `wouldConverge` SHALL be zero. A `would-converge` `uri` SHALL NOT make the worker exit with status 1.

#### Scenario: A dry run writes nothing
- **WHEN** the sweep runs with `KNOWLEDGE_RECONCILE_DRY_RUN=true` over a stuck `uri`
- **THEN** no `vector_store` or `vector_delete` call is made, the result lists the chunks it would retire, and the `uri` is still stuck

#### Scenario: A dry run does not report a uri as converged
- **WHEN** the sweep runs as a dry run over a stuck `uri`
- **THEN** the `uri`'s status is `would-converge`, with its winner, the versions it would retire and `chunksToRetire`, and the summary has `wouldConverge` 1, `converged` 0 and `chunksRetired` 0

#### Scenario: A dry run reports the other uris as a normal run would
- **WHEN** a dry run covers a stuck `uri`, a `uri` whose highest complete version is partly retired, and a `uri` whose only other version may still be being written
- **THEN** they are `would-converge`, `skipped` with the `reason` `winner-partly-retired`, and `unchanged`, and the summary counts one of each, with `converged` 0

#### Scenario: A normal run reports no would-converge
- **WHEN** a normal run converges a stuck `uri`
- **THEN** its status is `converged`, and the summary has `converged` 1 and `wouldConverge` 0

#### Scenario: The worker's summary keeps its keys and adds one
- **WHEN** the worker runs as a dry run over a stuck `uri`
- **THEN** the one JSON summary line has every key it had before and `wouldConverge`, its entry for the `uri` says `would-converge`, the closing log line carries `wouldConverge`, and the exit status is 0
