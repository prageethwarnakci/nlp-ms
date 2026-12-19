## A dispatch no longer loses its audit row or its answer when the catalogue cannot be read at audit time (issue #399)

`dispatchIntent` writes its `dispatches` audit row after the dispatch has answered, and building that row reads the operation
catalogue twice: once for `target_service`, and once for `operation_class_mismatch`. The catalogue is loaded the first time it is
needed and throws when its file is missing or invalid. When it could not be loaded at that point, the exception was not caught: the
call left no `dispatches` row, although the contract is one row per call regardless of outcome, and the controlled answer the
dispatch had already produced was lost. The caller got the generic `An unexpected error occurred while running the dispatchIntent
tool (requestId <id>)` text over MCP, or `EXECUTION_ERROR` over REST, instead.

Both reads now fail open, as the audit write itself does. If a read throws, the exception is logged on an error line named
`Dispatch audit could not read the operation catalogue`, with the call's `requestId` and the column it feeds (`auditField`), and its
text reaches the server log only. The column is recorded as `null`, the audit write is made as for any call, and the call returns
the answer it had already produced. The write itself is still fail-open: a write that fails or exceeds its deadline is only logged, as before. The two reads fail on their own: when only one throws, the other column keeps its value. A `null`
`target_service` or `operation_class_mismatch` on a row therefore now also means that the catalogue could not be read when the row
was written; the log line says which. Request and response shapes, codes and statuses are unchanged.
