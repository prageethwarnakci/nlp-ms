`resolveIntent` settles five open questions (issues #326 and #240, OpenSpec change `settle-resolve-intent-open-questions`):

- **A read or delete that names competing services and no id** keeps the ambiguity sentence and asks for the id in the same `guidance` (`TARGET_ID_REQUIRED`). The id alone settles the ambiguity for a read or delete, so one answer is enough. A draft operation (`TARGET_DRAFT_REQUIRED`) keeps the ambiguity sentence alone, as before.
- **An AI answer with no `entityConfidence`** no longer makes a location the deterministic lookup grounded read as "not grounded". When both resolvers named the same grounded location, service type and specification, the result carries the lookup's numbers with `locationStatus: "grounded"` and no `LOCATION_NOT_GROUNDED`. Every other case is held, as before.
- **An explicit `submit` wins on every request body**, including one only the AI resolved, in both directions. The submit-override warning describes the body that results. An omitted `submit` is unchanged.
- **A withhold because the operation catalogue holds the operation out of scope** writes one info log line with the request id and the operation. The response does not change.
- **`confidence` on a ready result** is documented in the user guide as the AI's own estimate. Readiness never depended on it, and still does not.

No MCP tool schema or REST path changes.
