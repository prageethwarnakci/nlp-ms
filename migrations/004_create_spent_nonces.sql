-- GitHub issue #350 (OpenSpec change share-dispatch-spent-nonce-store, design D6): the spent dispatch
-- confirmation-token and dispatch-verdict nonces, shared by every nlp-ms server process, so a nonce
-- spent by one process stays spent for all of them, across restarts and rollouts.
--   nonce_key   'token:<32 hex>' or 'verdict:<32 hex>'; the primary key arbitrates concurrent spends
--   expires_at  the expiry of the token or verdict it spends; the server prunes a row once
--               expires_at + 86400 s + 60 s is past (design D4), never at expires_at
--   spent_at    when it was spent
-- Correctness data, not audit data: no audit prefix, and the audit retention purge does not touch it.
-- IF NOT EXISTS, so an operator can apply it by hand before an upgrade (node dist/db/migrate-cli.js).
-- Forward-only, like 001-003: the previous version never reads it, and its rows must be kept (a lost
-- spend could be replayed while its token or verdict still verifies).
CREATE TABLE IF NOT EXISTS spent_nonces (
  nonce_key  TEXT PRIMARY KEY,
  expires_at TIMESTAMPTZ NOT NULL,
  spent_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_spent_nonces_expires_at ON spent_nonces (expires_at);
