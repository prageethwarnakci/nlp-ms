## The reconcile worker's closing log line carries `scannedChunks`, and three texts say what was measured

GitHub issue #315, OpenSpec change `reconcile-closing-line-scanned-chunks`.

- **Closing log line:** the knowledge cutover reconcile worker's last line (`Knowledge cutover reconcile complete`) now carries `scannedChunks`, the number of non-retired chunks the scan read, beside the counts it already had. The JSON summary line on stdout already had it and is unchanged, and so is the exit status.
- **CI evidence note:** when the integration-test helper that keeps a replaced nlp-ms pod's log cannot list the pods because the listing ran past its 70 s bound, its note now says `kubectl timed out after 70 s` instead of `kubectl could not run: spawnSync kubectl ETIMEDOUT`. A `kubectl` that cannot be started is still reported as `kubectl could not run`. The helper gains an optional `listingTimeoutMs`, default 70 s.
- **Comments only:** the comment above the plugin's `storeIfAbsent` no longer says that Qdrant 1.17's insert-only write "would replace the body of this function and nothing else": PR #298 measured Qdrant 1.17.1, whose insert-only upsert does not say whether it created the point, so a read-back would still be needed. The chart's `knowledgeReconcile.dryRun` comment names the `chunksWouldRetire` total.

Not changed: what the reconciler retires or reports in its JSON line, the plugin's behaviour, the chart's defaults and the pinned Qdrant version (v1.15.5).
