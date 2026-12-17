## 1. Test first (RED)

- [x] 1.1 Unit tests: escaping against a port of the kubelet's expansion, the limits with `$`, the NUL refusals (builder, shared check, REST route and MCP tool, failure classification, REST schema)
- [x] 1.2 Integration tests in `tests/integration/tools/manage-knowledge.test.ts` (`Job Mode Caller Text (#712, #629)`); run them against the old sources and see them fail

## 2. Implementation

- [x] 2.1 Escape the three values, count them as written
- [x] 2.2 Refuse a U+0000 in the content and the uri
- [x] 2.3 `npx tsc --noEmit`, eslint, `npm run typecheck:tests`, the unit tests that import the changed modules

## 3. Integration, docs, changelog

- [x] 3.1 Run the integration tests green on a cluster of this unit's own
- [x] 3.2 Docs: `docs/knowledge-restful-api.md` and the pages that state the limits, with answers captured from the cluster
- [x] 3.3 `changelog.d/carry-ingest-text-unchanged-in-job-env.bugfix.md`
- [x] 3.4 Sync the delta to `openspec/specs/knowledge-ingestion-job-caller-text/spec.md`
