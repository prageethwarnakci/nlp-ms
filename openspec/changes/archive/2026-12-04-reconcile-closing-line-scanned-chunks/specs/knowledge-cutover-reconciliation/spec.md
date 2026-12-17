## MODIFIED Requirements

### Requirement: The worker's closing log line carries the unchanged count and the dry run's chunk total
The worker's closing log line (`Knowledge cutover reconcile complete`) SHALL carry `unchanged`, `chunksWouldRetire` and `scannedChunks` with the values of the summary, beside every other key it carries (`uris`, `suspects`, `converged`, `wouldConverge`, `skipped`, `failed`, `chunksRetired`, `scanPages`, `scanTruncated`, `dryRun`). The JSON summary line SHALL carry `chunksWouldRetire`. The exit status SHALL NOT depend on `unchanged`, `chunksWouldRetire` or `scannedChunks`.

#### Scenario: A dry run's closing line
- **WHEN** the worker runs as a dry run over one stuck `uri` (3 chunks to retire) and one `uri` whose only other version may still be being written (nothing to retire)
- **THEN** the JSON summary line has `chunksWouldRetire` 3 and `unchanged` 1, the closing log line has `unchanged` 1 and `chunksWouldRetire` 3 beside its other keys, and the exit status is 0

#### Scenario: A normal run's closing line
- **WHEN** the worker converges a stuck `uri`
- **THEN** the closing log line has `unchanged` 0, `chunksRetired` 3 and `chunksWouldRetire` 0

#### Scenario: The closing line says how many chunks the scan read
- **WHEN** the worker's scan reads 10000 non-retired chunks and stops at a full page of a plugin that cannot page
- **THEN** the JSON summary line and the closing log line both have `scannedChunks` 10000 and `scanTruncated` true, and the exit status is 0
