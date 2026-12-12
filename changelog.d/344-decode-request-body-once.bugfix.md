## A Multi-Byte Character Split Between Two Chunks of a Request Body Is Read Whole

The server now decodes a POST or PUT body as UTF-8 once, over all of its bytes, on the REST API and on the MCP endpoint.

Before this change it decoded each chunk on its own as the chunk arrived. Some characters take two to four bytes, for example `é`, `€`, CJK characters or emoji. When such a character's bytes fell on both sides of a chunk boundary, it became two or more replacement characters (U+FFFD), with no error. The JSON still parsed, but an intent, a knowledge document's content or a `uri` held the wrong text. Large bodies, such as knowledge-base ingests, arrive in many chunks and were the most exposed.

Unchanged:
- The body cap from issue #318 still counts bytes, not characters.
- A body that is not valid JSON still gets 400 `INVALID_REQUEST`.
- Bytes that are not valid UTF-8 still become U+FFFD.

(GitHub issue #344.)
