## Why

The server-log warning `Knowledge ingestion job failed pod log tail` judges its first line against one line of context. A credential written over three or more lines, or with a blank line between its key and its value, whose key is before that line can have its value logged as written (GitHub issue #526, left after #452).

## What Changes

- The failed pod's log is read with `--tail=250` instead of `--tail=51`: the 50 lines that are logged and up to 200 lines of context, which are never logged. A read with `--tail=51` runs beside it and is used when the longer one fails.
- The context is judged as all the lines read before the logged text, and still also as the one line before it, so the change can only drop more lines.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `knowledge-ingestion-job-wait`: the requirement on the failed-pod diagnostics reads 200 context lines instead of one.

## Impact

`src/core/knowledge-ingestion-job.ts`, its unit tests, `docs/troubleshooting.md`. No change to any response, API, chart value or the shared redaction. Part of #526.
