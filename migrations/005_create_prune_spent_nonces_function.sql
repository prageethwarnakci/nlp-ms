-- GitHub issue #423 (OpenSpec change least-privilege-spent-nonces, design D2): the only way the server's database role removes a
-- spent nonce. It holds INSERT and SELECT on spent_nonces and EXECUTE on this function, never DELETE or TRUNCATE (the grants are
-- not here: the role names are chart values, and the migrate command grants them, src/db/audit-roles.ts).
--   SECURITY DEFINER with the owner's rights, so search_path is pinned: a look-alike object in a schema that comes first on the
--   caller's search_path must not redirect the delete.
--   The retention bound is inside: a row goes only when expires_at is more than 86460 seconds in the past on this database's
--   clock, the longest configurable token lifetime (86400 s) plus the clock skew allowance (60 s). The one argument is a batch
--   size, clamped to 1..10000 (null: 1000); no argument can shorten the bound.
-- 86460 is SPENT_NONCE_RETENTION_MS / 1000 (src/tools/confirmation-tokens.ts), and a test keeps them equal. To raise the longest
-- token lifetime, change the SQL first (a new migration), then the TypeScript: a TypeScript raise alone would prune live nonces.
-- CREATE OR REPLACE, so an operator can apply it by hand before an upgrade. Forward-only, like 001-004.
CREATE OR REPLACE FUNCTION public.prune_spent_nonces(p_batch_rows integer DEFAULT 1000)
RETURNS integer LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
  WITH batch AS (
    SELECT ctid AS row_id FROM public.spent_nonces
     WHERE expires_at < pg_catalog.now() - interval '86460 seconds'
     LIMIT greatest(1, least(coalesce(p_batch_rows, 1000), 10000))
  ), gone AS (
    DELETE FROM public.spent_nonces WHERE ctid IN (SELECT row_id FROM batch) RETURNING 1
  )
  SELECT pg_catalog.count(*)::integer FROM gone
$fn$;
REVOKE ALL ON FUNCTION public.prune_spent_nonces(integer) FROM PUBLIC;
