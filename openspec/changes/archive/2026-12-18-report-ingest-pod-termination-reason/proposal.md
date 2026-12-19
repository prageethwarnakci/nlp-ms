## Why

A knowledge ingestion Job whose container is killed for running out of memory fails with the same message as any other failure: the pod summary reads `<pod>=Failed`. The reason is on the pod only, and Kubernetes deletes the pod with the Job after `ttlSecondsAfterFinished` (300 s). The advice to raise `knowledge.ingestionJob.resources.limits.memory` (GitHub issue #584) can only be followed by someone who learns the cause within that window (GitHub issue #620).

## What Changes

- The pod summary of the ingest failure diagnostics reads `<pod>=<phase>/<reason>` when the worker's container ended with a reason from a fixed list.
- A reason outside the list, and no reason, leave `<pod>=<phase>` as before.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `knowledge-ingestion-job-wait`: the pod diagnostics carry the worker container's termination reason.

## Impact

- `src/core/knowledge-ingestion-job.ts`: the pod diagnostics read and the pick of the first `Failed` pod.
- The error message gains an optional `/<reason>` per pod. Prefix, error code, HTTP status and response shape are unchanged.
