## 1. Tests first

- [x] 1.1 Plugin unit tests: each collection tool of the worker is refused on another collection, the exact-name rule, the server token and open mode unchanged
- [x] 1.2 Server contract test: the ingest, sync and reconcile code makes no call the plugin refuses
- [x] 1.3 Integration test: worker token refused on another collection, and the collection is unchanged

## 2. Implementation

- [x] 2.1 Shared constant module; `isCollectionPermitted` in `auth.ts`; the check and log line in `server.ts`

## 3. Documentation

- [x] 3.1 `SECURITY.md`, deployment guide, troubleshooting, plugin-boundary analysis, chart notes and values comment, changelog fragment
