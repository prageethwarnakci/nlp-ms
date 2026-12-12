## The AI's Confidence Numbers Are Checked, and Its Domain Candidate List Is Capped

Nothing checked the AI's own confidence numbers in a `resolveIntent` answer: the overall `confidence` and the three `entityConfidence` numbers (`location`, `serviceType`, `spec`). On a path that returns the AI's answer, a missing number, a string, `1e999` (Infinity in JSON) or an `entityConfidence` that was not an object made the response fail the tool's own output schema, so an MCP caller got a protocol error. On the agree path, and on a read, that happened beside a dispatch-ready result. An `entityConfidence` written as a string made the request fail with `UNEXPECTED_ERROR`. A number such as `-0.2` or `1.5` was returned as written, although every confidence is 0 to 1. The AI's list of competing domains had no size limit either: 50 entries were returned whole.

`resolveIntent` now checks these numbers once, as the AI's answer comes in. A number is never clamped:
- A `confidence` outside 0 to 1 is removed. On a resolved answer the service still computes it from the entity numbers.
- A broken entity number takes the deterministic path's number when that path resolved the same location, service type or specification.
- Otherwise the whole `entityConfidence` is removed.

At most 8 AI domain candidates are returned: the first 8 valid ones. Honest numbers and lists are returned exactly as written. No dispatch decision becomes looser, and no schema or REST path changes. See GitHub issue #313.
