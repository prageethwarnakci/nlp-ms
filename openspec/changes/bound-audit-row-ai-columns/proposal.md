## Why

After #449 bounded `spec_id`, the `resolutions` audit row still stores other AI-written values unbounded (GitHub issue #484). `buildResolutionAuditData` (`src/tools/intent-resolution.ts`) copies `constraints.serviceType` (`domain_key`), `specification.specKey` (`spec_key`), `constraints.locationId` (`location_id`) and the operation's `service`, `operation` and `operationClass` (`operation_service`, `operation_name`, `operation_class`) as the AI wrote them. `domain_key`, `location_id` and `operation_name` are btree-indexed (`migrations/001_create_resolutions_table.sql`); an incompressible value over about 2.7 KB in an indexed column fails the insert ("index row size exceeds btree version 4 maximum 2704") and `writeResolution` is fail-open, so the whole audit row is lost. The unindexed columns have no such failure but store a long, multi-line or credential-bearing string that the audit REST API returns. The review of #485 (CR-001) added `domain_key` to the issue: a 3,000-character AI-written `serviceType` reached the row on both the regex+AI and the AI-only path.

## What Changes

- The row stores each of the six columns cut to the identifier bound (64 characters, the cut ending in `...(truncated)`), on one line, trimmed, with credential-shaped text redacted: the same rule as `spec_id` (`boundAiText(..., MAX_AI_IDENTIFIER_LENGTH)`). An absent value stays `NULL`. A catalogue value (`AU-NSW-SYD-HOSP-001`, `lb-spec`, `createIntent`, `write`) is one short token and is stored unchanged, so an audit filter by a real `domainKey` or `operationName` still matches.
- The result the caller gets, the `constraints` and `request_body` JSON columns, and every other column do not change.
- The bounded-ai-text capability gets one requirement for these columns, next to the `spec_id` one.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `bounded-ai-text`: a new requirement, "The other AI-written identifier columns of the audit row are bounded the same way".

## Impact

- Code: `src/tools/intent-resolution.ts` (`buildResolutionAuditData` and one small helper beside `boundedSpecId`).
- Tests: `tests/unit/tools/intent-resolution-audit-mapping.test.ts` (per column), `tests/unit/db/audit-repository.test.ts` (real Postgres, testcontainers: 3,000-character incompressible `location_id`, `operation_name` and `domain_key`).
- Docs: `docs/nlp-dev-cluster-commands.md` (next to the `spec_id` paragraph); the main spec synced in the same PR.
- MCP tool schemas, REST paths and shapes, the migration and the table: unchanged. No migration; reverting the PR restores the unbounded copy.
- Known limitation: the `constraints` and `request_body` JSONB columns still hold the AI-written values whole; they are not indexed and are out of scope here.
