## MODIFIED Requirements

### Requirement: A rollback or another cutover beside a reconciliation is not undone by it
The reconciler SHALL leave a `uri` alone when its winner already has a retired chunk (a rollback in flight, or one that stopped half way), reporting it skipped with a warning. It SHALL retire the chunks of a `uri` one at a time and, right before writing each chunk, read the `uri` again with the plugin's write guard (capability `vector-write-guard`, the `uri` as the key) and plan again from that read: it SHALL stop, writing nothing more, when the winner is no longer the same or has a retired chunk, SHALL skip a chunk that is no longer to be retired, and SHALL write a chunk from the fresh payload, with the guard token of that read, with the plugin's payload-only update (capability `vector-payload-update`). When the plugin refuses that write (another lifecycle operation wrote the `uri` after the re-check), the reconciler SHALL stop, writing nothing more, and report the `uri` skipped as changed concurrently. When the chunk no longer exists (it was deleted after the re-check), nothing SHALL be written or created for it, it SHALL be counted neither as retired nor as not retired, and the reconciler SHALL stop, writing nothing more, and report the `uri` skipped as changed concurrently. When the re-check returns no guard token, or the plugin answers the write with `UNKNOWN_TOOL` (both: a plugin older than the server, which writes nothing), or answers it without saying whether the guard let it through, the reconciler SHALL stop, writing nothing more, report the `uri` skipped with the reason `unguarded-plugin`, and log a warning with the `requestId` and the `uri` that names the cause. When a run has written at least one chunk and every chunk of the `uri` that is still stored is then retired, and a chunk of its winner is still stored, it SHALL log an error with the `requestId` and the `uri` and report the `uri` failed, and it SHALL NOT repair that state by setting any chunk `active`; a `uri` with no chunk left at all SHALL NOT be reported failed for this, and one with no chunk of its winner left (a flip never removes a point, so a delete removed it) SHALL be reported skipped as changed concurrently, with a warning. The guard is atomic within one plugin process (capability `vector-write-guard`).

#### Scenario: A rollback that completes after the reconciler's read
- **WHEN** a `uri` has two active complete versions, the reconciler has read it, a rollback to the older version completes, and the reconciler then continues
- **THEN** the reconciler re-reads the `uri`, sees that its winner changed, makes no write, reports the `uri` skipped as changed concurrently, and the rolled-back version stays active

#### Scenario: A rollback that stopped half way
- **WHEN** the highest complete version of a `uri` has some chunks retired and others active, beside an older active version
- **THEN** the reconciler retires nothing, reports the `uri` skipped as winner partly retired, and logs a warning with the `requestId`, the `uri` and the winner

#### Scenario: A chunk someone else already retired
- **WHEN** another reconciliation or an ingest cutover retires a chunk that this reconciliation planned to retire, before this one writes it
- **THEN** this reconciliation does not write that chunk and still retires the others

#### Scenario: A rollback whose retire lands between the reconciler's re-check and its write
- **WHEN** a rollback to the older version of a stuck `uri` has activated it, the reconciler re-checks (the newer version is still its winner), and the rollback then retires the newer version before the reconciler writes
- **THEN** the reconciler's write is refused, it writes nothing more, it reports the `uri` skipped as changed concurrently, and the older version stays active with every chunk

#### Scenario: A whole rollback between the re-check and the first write
- **WHEN** a rollback to the older version completes after the reconciler re-checked and before it writes its first chunk
- **THEN** that write is refused, no chunk of the older version is retired, and the reconciler reports the `uri` skipped as changed concurrently

#### Scenario: A delete of the uri between the re-check and the write
- **WHEN** the reconciler has re-checked a stuck `uri` and, before it writes, a `deleteByUri` of the `uri` completes
- **THEN** no chunk of the `uri` exists afterwards, the reconciler reports the `uri` skipped as changed concurrently with no chunk counted as retired, and the run does not fail

#### Scenario: A delete still running that removed the winner first
- **WHEN** the reconciler has re-checked a stuck `uri`, a `deleteByUri` of the `uri` has deleted the winner's chunks but not yet the lower chunk the reconciler is retiring, and the reconciler then retires that chunk
- **THEN** the reconciler reports the `uri` skipped as changed concurrently, logs no error, and the run does not fail

#### Scenario: A plugin that cannot guard
- **WHEN** the reconciler's re-check returns no guard token
- **THEN** the reconciler writes nothing for that `uri`, reports it skipped with the reason `unguarded-plugin`, and logs a warning with the `requestId` and the `uri`

#### Scenario: A plugin without the payload-only update
- **WHEN** the reconciler's write is answered with `UNKNOWN_TOOL`
- **THEN** nothing is written for that `uri`, it is reported skipped with the reason `unguarded-plugin` and no chunk counted as retired, and a warning with the `requestId` and the `uri` names the plugin as older than the server

#### Scenario: No active chunk is left
- **WHEN** a write of the reconciler was made without the guard (the plugin answered it without saying whether the guard let it through) and it leaves every chunk of the `uri` retired
- **THEN** the reconciler logs an error with the `requestId` and the `uri`, reports the `uri` failed, sets no chunk `active`, deletes no point, and the data is still stored
