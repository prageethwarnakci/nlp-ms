## ADDED Requirements

### Requirement: The summary totals the chunks a dry run would retire
The summary of every run SHALL carry `chunksWouldRetire`, the sum of `chunksToRetire` over the `uri`s with the status `would-converge`. In a dry run it SHALL be the number of chunks the run would retire; in a normal run it SHALL be zero, and the chunks the run wrote SHALL stay counted in `chunksRetired`. A `uri` with any other status SHALL NOT add to it. Every other key of the summary SHALL keep its value.

#### Scenario: A dry run totals the chunks it would retire
- **WHEN** a dry run covers two stuck `uri`s whose plans retire 2 and 1 chunks
- **THEN** both `uri`s are `would-converge` with `chunksToRetire` 2 and 1, and the summary has `chunksWouldRetire` 3, `wouldConverge` 2 and `chunksRetired` 0

#### Scenario: A normal run has no chunks it would retire
- **WHEN** a normal run converges a stuck `uri` by retiring 3 chunks
- **THEN** the summary has `chunksRetired` 3 and `chunksWouldRetire` 0, although the `uri`'s result carries `chunksToRetire` 3

#### Scenario: A dry run's other uris add nothing
- **WHEN** a dry run covers a stuck `uri`, a `uri` whose highest complete version is partly retired, and a `uri` whose only other version may still be being written
- **THEN** `chunksWouldRetire` equals the stuck `uri`'s `chunksToRetire`

#### Scenario: A dry run whose uri read fails
- **WHEN** a dry run's read of its only suspect `uri` fails
- **THEN** the `uri` is `failed`, `chunksWouldRetire` is 0 and the worker exits with status 1

### Requirement: The worker's closing log line carries the unchanged count and the dry run's chunk total
The worker's closing log line (`Knowledge cutover reconcile complete`) SHALL carry `unchanged` and `chunksWouldRetire` with the values of the summary, beside every key it already carries (`uris`, `suspects`, `converged`, `wouldConverge`, `skipped`, `failed`, `chunksRetired`, `scanPages`, `scanTruncated`, `dryRun`). The JSON summary line SHALL carry `chunksWouldRetire`. The exit status SHALL NOT depend on either value.

#### Scenario: A dry run's closing line
- **WHEN** the worker runs as a dry run over one stuck `uri` (3 chunks to retire) and one `uri` whose only other version may still be being written (nothing to retire)
- **THEN** the JSON summary line has `chunksWouldRetire` 3 and `unchanged` 1, the closing log line has `unchanged` 1 and `chunksWouldRetire` 3 beside its other keys, and the exit status is 0

#### Scenario: A normal run's closing line
- **WHEN** the worker converges a stuck `uri`
- **THEN** the closing log line has `unchanged` 0, `chunksRetired` 3 and `chunksWouldRetire` 0
