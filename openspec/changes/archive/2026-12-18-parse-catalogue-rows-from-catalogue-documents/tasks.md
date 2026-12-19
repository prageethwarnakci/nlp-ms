## 1. Tests first

- [x] 1.1 Unit tests: rows in other documents are ignored, rows in catalogue documents are read, the domain is not picked from another document's query pattern (`tests/unit/tools/intent-resolution-catalogue-source.test.ts`)
- [x] 1.2 Integration case in the `ai-stub` batch: an AI create naming a row of another document is held by `SPEC_NOT_IN_CATALOGUE`

## 2. Implementation

- [x] 2.1 Read rows from catalogue documents' text in both readers
- [x] 2.2 Rename the fixture uris in `manage-knowledge.test.ts`
- [x] 2.3 Documentation and changelog fragment
