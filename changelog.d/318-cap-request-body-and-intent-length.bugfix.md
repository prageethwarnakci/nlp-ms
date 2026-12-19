## Request Bodies Are Capped, and resolveIntent Refuses an Intent Over 2,000 Characters

**Request bodies are now capped before they are read.** Every POST and PUT body, on the REST API and on the MCP endpoint, is read under one cap.
- **The value:** 6 bytes per character of the knowledge-base content limit, plus 1 MiB. With the default limit (`knowledge.validation.maxContentLength`, 10,485,760 characters) that is 63,963,136 bytes (61 MiB).
- **Why that value:** a knowledge-base ingest at its maximum content length is never refused by the cap, however its JSON was encoded. The 1 MiB covers the `uri`, the metadata and the JSON around them. Neither field has a size limit of its own, so an ingest whose `uri` and metadata take more than about 1 MiB beside content at the limit now gets the 413 too.
- **No new setting:** the cap follows `maxContentLength`, so raising that value raises the cap too.
- **Over the cap:** a body gets the existing 413 `PAYLOAD_TOO_LARGE`, whether or not it declares `Content-Length`. The connection is then closed, and the rest of the body is never read.

Before this change, the server read and parsed a body of any size: the cap existed in the code, but nothing passed it. Had it been passed, a body sent without `Content-Length` would have got a reset connection instead of the 413.

**resolveIntent refuses an intent over 2,000 characters.** The longest intent in the repository's tests and docs is 852 characters. A longer one gets `resolved: false`, `refinementNeeded: true`, `dispatch.ready: false` and one error `{ code: 'VALIDATION_FAILED', reason: 'INTENT_TOO_LONG', httpStatus: 422 }`, together with the `requestId` and any `sessionId` the caller sent.
- **Nothing reads it:** no AI call, knowledge-base search or audit row follows, and only the intent's length is logged.
- **Both interfaces:** the MCP tool and `POST /api/v1/nlp/resolutions` answer alike.
- **No schema change:** `RESOLVE_INTENT_TOOL_INPUT_SCHEMA` is unchanged. The limit is checked in the handler.

Requests under both limits behave as before. (GitHub issue #318, OpenSpec change `cap-request-body-and-intent-length`.)
