-- OpenSpec change add-per-caller-authentication (design D6): the caller on the audit rows.
-- One nullable column on each table, forward-only, no default and no index. The service writes the caller's id or
-- shared-token, and anonymous in single-token mode, so NULL means the row was written before this column existed.
-- The chart applies migrations after the upgrade, so the service writes without the column until this has run
-- (src/db/audit-repository.ts).
ALTER TABLE resolutions ADD COLUMN caller_id TEXT;
ALTER TABLE dispatches ADD COLUMN caller_id TEXT;
