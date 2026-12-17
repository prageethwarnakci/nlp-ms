## Fix Output Schema Validation Failure on Ambiguous Resolutions

`resolveIntent` could fail with an MCP output-validation error (`-32602`) instead of returning a usable ambiguity response, when the AI path resolved an ambiguous request (e.g. `"create delete lb in melbourne"`, where both a create and a delete verb are detected, or an intent matching multiple KB domains).

The merge logic's ambiguity branch returned before any sanitization or defaults-backfill ran, so an AI response with an incomplete candidate item (missing `domainKey`/`serviceType`/`matchedAlias`) or a partial `constraints` object (missing `serviceClass`/`priority`/`redundancyRequired`) passed straight through and failed the tool's own output schema.

The ambiguity branch now drops incomplete candidate items (or the whole `candidates` field if none remain valid) and strips an incomplete `constraints` object, rather than fabricating values for a result that has no single winning answer yet.
