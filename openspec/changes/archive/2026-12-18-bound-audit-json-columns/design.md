## Context

Facts about `main` at 48e17631, each read from the code:

- `executeRequest` reads the downstream body whole: `response.json()` or `response.text()` (`src/clients/intent-management-client.ts:66-67`), under a 30 s timeout and no size limit. `handleDispatchIntentToolInner` returns it as `response.body` (`src/tools/dispatch-intent.ts:961-965`).
- `buildDispatchAuditData` copies it: `downstream_response: result.response?.body ?? null` (`:1080`). `error_detail: result.error ?? null` (`:1081`) is the service's own `{ code, message }`: a downstream answer goes to `reason` and `response.body` (`:959-965`), never to `error`. `operation_class_mismatch` is `{ supplied, catalogue }` from a fixed vocabulary.
- `toJsonbParam` (`src/db/audit-repository.ts:221-234`) is the one helper through which nine JSON columns are bound: `entity_confidence`, `constraints`, `targets`, `request_body`, `warnings`, `errors` in `insertResolution` (`:255-290`) and `downstream_response`, `error_detail`, `operation_class_mismatch` in `insertDispatch` (`:300-327`). It cleans NUL and lone surrogates (#509, #528, #529) and does nothing about size.
- The readers: `queryResolutions`, `queryDispatches` and `getResolutionWithDispatches` run `SELECT *` (`src/db/audit-query-service.ts:54`, `:90`, `:103`, `:107`), filter on text, timestamp and boolean columns only, and read inside no JSON column. The three REST handlers return the rows as they come and store the page in Redis with `JSON.stringify` (`src/interfaces/rest-api.ts:706-756`, `src/cache/audit-cache.ts:103`). The response schema is open: `AuditRowSchema = z.record(z.string(), z.unknown())` (`src/interfaces/schemas/audit.ts:41`). The retention purge deletes by `created_at` (`src/jobs/audit-retention-worker.ts:31-32`). A search of `src/` and `packages/` for the SQL that touches the two tables finds no other reader. So no logic depends on a JSON column holding the whole value; the readers display it.
- The spec says the opposite of this change today: the `bounded-ai-text` requirement on the dispatches identifier columns ends "The JSON columns ... SHALL NOT be cut" and has the scenario "The downstream response is not cut" (`openspec/specs/bounded-ai-text/spec.md:473`, `:489-491`). #549's design D3 (archived as `clean-dispatches-audit-row-values`) left the size open: cutting JSON "would either produce invalid JSON or need an invented summary format; a size limit is a product decision".
- A probe in the #549 review stored a 2,000,000-character string in `downstream_response` without an error, so Postgres does not stop it; the size is the service's to decide.

## Goals / Non-Goals

**Goals:**
- A single large value can no longer make a newly written audit row unboundedly large, so no REST response or cache entry is made unboundedly large by one such value (D4 says what stays unbounded).
- The row stays written, valid, queryable JSON, and says that it was bounded and how big the value was.
- The change is one decision in one place, and the owner can read what it costs.

**Non-Goals:**
- What `executeRequest` reads from the downstream call (option 3), a migration, retention or pruning of rows, and the types of the columns (the issue's scope; the brief's "not in scope").
- Bounding text columns (the identifiers have their own bounds, #449, #484, #529; `human_expression` is capped at 2,000 characters by the intent limit).

## Decisions

### D1. The three options, and what each does to the audit query service

| Option | What a column holds | Effect on `audit-query-service` and the REST API | Cost |
|---|---|---|---|
| **1. Marker** (chosen) | The value whole up to 64 KiB; above it `{"_truncated": true, "original_bytes": n, "sha256": "…"}` | No code change in the query service, the handlers or the schema: the row is as before and the oversized column reads as the marker, an object. Filters, paging and the cache are untouched. The JSON columns of a row written from now on are bounded, so one value no longer makes a response unboundedly large (D4). | A very large answer cannot be replayed from the row. Its size and digest stay. |
| **2. Digest and a bounded excerpt** | The marker plus the first N characters of the JSON text | No code change either. The oversized column reads as an object with a string excerpt, which is the front of a serialised value, not a JSON value, and can end inside a token. | Part of a body is stored, and it may hold a credential or personal data, so it needs the redaction the audit text columns have, or it widens what the audit trail leaks. N is one more number to decide and to document. |
| **3. Keep every column whole, bound the downstream read** | The value, always | No change to the audit service. But `executeRequest` has to refuse or cut a body over the limit, so the `dispatchIntent` answer a caller gets for a large read changes (a published tool contract), and the row holds whatever the limit allows. | A product-level, caller-visible change to every dispatch. It is the only option that bounds the memory the server reads, which is a different problem from what the audit row keeps. |

1 and 3 do not exclude each other: 3 bounds what is read, 1 bounds what is kept. 2 keeps part of a value to be a little more useful than 1, at the price of the leak.

### D2. Why option 1

It is the smallest change that bounds the row and keeps it honest. It stores nothing of an oversized value (no new place for a credential or personal data), keeps the row valid JSON (so `downstream_response->>'_truncated'` works in SQL, and a client that parses the column never meets a half value), and avoids the two traps D3 of #549 named: a cut JSON text is not JSON, and a summary format is an invention. It changes nothing the caller of the dispatch tool sees (the result still holds the whole body), but a reader of the audit REST API sees the marker for an oversized column: that is the cost the owner is asked to accept (D1, D8). The owner can move to 2 or 3 later without undoing it.

### D3. Where it applies: `toJsonbParam`, so all nine columns

The bound goes where the row is written, after the clean, in the one helper both inserts use (as #509 and #529 did for the clean). The mapper stays pure and its output, which a test writes to a real database, is unchanged; a later writer of either row cannot skip the bound. The nine columns share the helper, so they share the bound. `downstream_response` is the one column whose size a third party, the downstream service, decides. `error_detail` and `operation_class_mismatch` are the service's own small objects (read from the code), and the six `resolutions` columns are copies of the AI-resolved result, whose size was not measured here, which is one more reason to bound them in the same place. One rule for the whole audit trail is easier to state than a column list, and a future source of large values in any column cannot reopen the hole. Alternative rejected: bounding `downstream_response` alone, in the mapper, which leaves eight columns with no rule and a second place to look.

### D4. The bound: 65,536 bytes of compact UTF-8 JSON, after the clean

- **A constant, `AUDIT_JSON_MAX_BYTES = 65_536`**, exported like `AUDIT_WRITE_DEADLINE_MS`. 64 KiB is the dispatcher's recommendation; it is a policy choice, not a measurement (no body-size distribution was taken for this change). It is far above the small objects the service writes itself (`error_detail`, `operation_class_mismatch`). It bounds each row: a dispatch row holds three JSON columns, so a row written from now on carries at most 192 KiB of JSON column text (64 KiB when only `downstream_response` is large), and a resolution row holds six, so at most 384 KiB. A page of either list endpoint is at most 100 rows (`clampLimit` in `src/db/audit-query-service.ts`): at most 18.75 MiB of JSON column text for the dispatches list and at most 37.5 MiB for the resolutions list, counting no other column and no response framing. It does not bound every response: `getResolutionWithDispatches` returns every dispatch of one resolution with no `LIMIT` (`src/db/audit-query-service.ts:106-109`), so that response is bounded per row and not in total, and a row stored before this change keeps its whole value until the retention purge deletes it.
- **Not a setting.** A setting is a chart value, a parse rule, a range check and a doc entry, and it lets two deployments answer the same question differently. The constant is one line to change if the owner wants another number.
- **Bytes, not characters,** because bytes are what Postgres receives and what a REST response carries; a limit in UTF-16 units would let a text of four-byte characters take twice the room.
- **After the clean,** because the cleaned text is what would be stored. The clean can shrink a value: a NUL is the six bytes `\u0000` in JSON text and the three bytes of U+FFFD after. A value is at the bound when its text is exactly 65,536 bytes; one byte more is a marker.
- **The text is compact** (`JSON.stringify` without spacing), the form the insert binds; Postgres' own JSONB form is not measured.

### D5. The marker

`{"_truncated": true, "original_bytes": <n>, "sha256": "<64 hex>"}`, the three keys only, valid JSON, bound as the whole column value. `original_bytes` is the byte size of the text of D4; `sha256` is the lowercase hex SHA-256 of that text's UTF-8 bytes. It is an object, not `null` or a string, so an oversized column can be told from an absent one and can be queried; the underscore sets `_truncated` apart from the keys a downstream body uses.

What the digest is: the digest of the text this service serialised from the parsed body after the clean, not of the downstream's wire bytes (a parse and serialise can reorder integer-like keys and rewrite numbers). It lets two oversized answers be compared and lets anyone who holds a body check it by serialising it the same way. It cannot recover anything. The marker does not record the bound: the bound is a documented constant, and a change to it is a documented change.

### D6. Not logged

No log line is written when a column is replaced: the marker in the row is the record, as U+FFFD is for the clean (#509, #529). A line would need the column and the request id, which the helper has not got, and a downstream that always answers large would write one per call. If the owner wants one, it is a small addition at the two inserts.

### D7. Why the result the caller gets does not change

The write happens after `handleDispatchIntentToolInner` has returned and the mapper has built its object; `toJsonbParam` reads the value and returns a string, and mutates nothing (a test pins that). The caller still gets the whole body.

### D8. Human design gate

The gate applies, so the pull request is held for the owner, with `## Human decision needed` at the top of its description and no merge watcher armed. Three of its items: the issue leaves the choice to a human ("needs an owner decision"); the change modifies a `bounded-ai-text` requirement and the decision of #549's D3; and it changes what the audit REST API returns for an oversized row (additive, on oversized rows only, in a field the schema leaves open). The recommendation is option 1.

## Risks / Trade-offs

- [A large downstream answer cannot be replayed from its audit row] → its size and digest are kept; the caller received the whole answer; the downstream service holds its own record; the bound is one constant.
- [A response can still be large: the correlated endpoint has no limit on the number of dispatches, other columns and the framing count, and rows stored before this change stay whole] → each JSON column of a new row is bounded; paging the correlated endpoint is a separate change and not part of #554.
- [64 KiB is a choice, not a measurement] → stated in the docs and the PR; one constant to change; the owner may pick another number with the option.
- [A body shaped like the marker is stored as written when it is under the bound, and reads like one] → the trail is a display aid and a marker is no security fact; the docs say the marker is told by `original_bytes` and `sha256` and by its size.
- [The text is serialised and hashed on the dispatch's critical path (the handler awaits the audit write)] → the serialise already ran there before this change, and the byte count and the SHA-256 cost less than it: measured on the host (Node v26.15.0) for a body of 11,720,585 bytes, `JSON.stringify` 25 ms, the byte count 1 ms, the SHA-256 5 to 6 ms (two runs; without the clean's replacer, which makes the serialise slower). What bounds the memory and the time spent on a huge body is option 3, which this change does not make.
- [Rows stored before this change stay whole] → no migration (out of scope); the retention purge deletes them after 90 days by default.
- [The `resolutions` columns are covered too] → they share the helper, hold small values, and a value over 64 KiB there is as unwanted as in a dispatch row (D3).
- [Two rows written under different bounds, if the constant changes later] → `original_bytes` of a marker shows what it replaced; the change would be documented and have a changelog fragment.

Failure modes considered: data drift (above, the constant); a value that cannot be serialised to text (a function or a symbol: `JSON.stringify` returns `undefined`, which the helper turns into `NULL` as the driver did before, not into a thrown error); a value that cannot be serialised at all (a BigInt or a cycle: it throws as before, and the write fails open).

## Migration Plan

No migration, no data change. Roll back by reverting the pull request: new oversized values are stored whole again; rows that hold a marker keep it, and a marker is valid JSON.
