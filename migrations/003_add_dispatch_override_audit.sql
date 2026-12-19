-- Issue #237 (Phase 1): record an accepted dispatchIntent override in the audit row.
-- Five nullable columns, forward-only, no default and no index. A row written before this
-- migration reads NULL in every one of them, so override_accepted IS NULL means "not recorded",
-- which a default of FALSE would turn into a false "no override" for rows nobody can check.
--   override_accepted         the override passed the confidence and candidates checks (it does not
--                             mean the override changed the outcome)
--   posted_dispatch_ready     the dispatch.ready value the caller posted, as a boolean
--   target_id                 the id the posted operation target names
--   request_path              the path of the request that was built or sent
--   operation_class_mismatch  {"supplied", "catalogue"} when the class the caller supplied differs
--                             from the operation catalogue's; the raw label is never stored
ALTER TABLE dispatches ADD COLUMN override_accepted BOOLEAN;
ALTER TABLE dispatches ADD COLUMN posted_dispatch_ready BOOLEAN;
ALTER TABLE dispatches ADD COLUMN target_id TEXT;
ALTER TABLE dispatches ADD COLUMN request_path TEXT;
ALTER TABLE dispatches ADD COLUMN operation_class_mismatch JSONB;
