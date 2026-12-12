## The Knowledge-Base Reconciler's Dry Run Totals the Chunks It Would Retire

The cutover reconciler's summary line has a new field, `chunksWouldRetire`: in a dry run (`knowledgeReconcile.dryRun=true`, `KNOWLEDGE_RECONCILE_DRY_RUN=true`) it is the number of chunks the run would retire, the sum of `chunksToRetire` over the `uri`s it reports as `would-converge`. An operator reviewing a dry run before the first real deploy no longer adds the entries up by hand. A normal run has `chunksWouldRetire: 0` and still counts what it retired in `chunksRetired`.

The closing log line (`Knowledge cutover reconcile complete`) now carries `unchanged` and `chunksWouldRetire` as well. No key of either line is removed or renamed, and what a run retires, the exit status and the scan are unchanged. `docs/troubleshooting.md` shows both lines for a dry run and a real run.

Also corrects two OpenSpec documents: the audit spec of `audit-accepted-dispatch-overrides` now gives `dry_run` as the outcome of a dry-run read (GitHub issue #285), and the design of #255 records that Qdrant 1.17's insert-only upsert, measured on `v1.17.1`, does not say whether it created the point, so it cannot be the version claim in one call. The pinned Qdrant version is unchanged.
