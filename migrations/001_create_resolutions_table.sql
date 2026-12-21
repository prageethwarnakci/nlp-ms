-- PRD #40: audit trail — one row per resolveIntent call.
CREATE TABLE resolutions (
  id                 UUID PRIMARY KEY,
  request_id         TEXT NOT NULL,
  session_id         TEXT,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  human_expression   TEXT NOT NULL,
  resolved           BOOLEAN NOT NULL,
  confidence         NUMERIC,
  entity_confidence  JSONB,
  domain_key         TEXT,
  spec_id            TEXT,
  spec_key           TEXT,
  location_id        TEXT,
  constraints        JSONB,
  targets            JSONB,
  operation_service  TEXT,
  operation_name     TEXT,
  operation_class    TEXT,
  resolution_path    TEXT,
  dispatch_ready     BOOLEAN,
  request_body       JSONB,
  warnings           JSONB,
  errors             JSONB
);

CREATE UNIQUE INDEX idx_resolutions_request_id ON resolutions (request_id);
CREATE INDEX idx_resolutions_session_id ON resolutions (session_id);
CREATE INDEX idx_resolutions_created_at ON resolutions (created_at);
CREATE INDEX idx_resolutions_spec_id ON resolutions (spec_id);
CREATE INDEX idx_resolutions_domain_key ON resolutions (domain_key);
CREATE INDEX idx_resolutions_operation_name ON resolutions (operation_name);
CREATE INDEX idx_resolutions_location_id ON resolutions (location_id);
