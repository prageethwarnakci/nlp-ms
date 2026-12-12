## A dispatch no longer loses its audit row to a colliding request id (issue #433)

`dispatchIntent` minted the id of its `dispatches` audit row, `dispatches.request_id`, with `Math.random().toString(36).substring(7)`: a
short base-36 string with no time part. The column has a unique index and the audit write fails open, so when two dispatches drew
the same string, on one server or across replicas, the second one lost its audit row and only a warning was logged. The dispatch
itself still ran.

The id is now `disp_<milliseconds>_<uuid>`, minted by the same helper as the `mcp_`, `rest_` and `req_` ids, for example
`disp_1767225600000_6c1d9a52-7e3b-4f08-8a1c-0123456789ab`. It is 55 characters, the length of the longest of those ids. The prefix is
`disp` and not `dispatch`, because `dispatch_` would make an id of 59 characters. The id is the one the audit row, the call's log
lines and the message of an `INTERNAL_ERROR` answer carry, and it needs no state shared with any other process.

Nothing reads `dispatches.request_id` by value: `GET /api/v1/nlp/audit/dispatches` filters on `resolution_request_id`, the id of the
resolve call that came with the posted result, and that value is unchanged. The column is `TEXT`, so no migration is needed. Rows
written before this change keep their short ids; a client that matched a dispatch id against the old base-36 shape must stop doing so.
