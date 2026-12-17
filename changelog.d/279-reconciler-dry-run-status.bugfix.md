## Report What the Knowledge-Base Reconciler's Dry Run Would Do, Not That It Converged

The cutover reconciler's dry run (`knowledgeReconcile.dryRun=true`, `KNOWLEDGE_RECONCILE_DRY_RUN=true`) writes nothing, but it reported each `uri` it would retire down to its winner with the status `converged` and counted it in the summary's `converged`, the same word a normal run uses for `uri`s it really retired. A dry run's line therefore showed `"converged":1` beside `"chunksRetired":0`.

A dry run now gives such a `uri` the status `would-converge` and counts it in a new summary field, `wouldConverge`; its `converged` is 0. A normal run reports `converged` as before, with `wouldConverge: 0`. Every other key of the summary line is unchanged, and the closing log line (`Knowledge cutover reconcile complete`) carries `wouldConverge` too. What a normal run retires, the exit status and the scan are unchanged. Anyone who read `converged` from a dry run to see how many `uri`s would change should read `wouldConverge` instead. `docs/troubleshooting.md` shows both runs.

Also corrects one paragraph of the design of #255 (`openspec/changes/archive/2026-12-04-guard-concurrent-kb-ingest-versions/design.md`): Qdrant `v1.15.5` does honour an upsert with `update_filter`, as #263 measured; only the insert-only `update_mode` (1.17) is ignored there. The decision of #255 stands.
