-- PRD #40: audit trail — one row per dispatchIntent call, soft-correlated to
-- resolutions.request_id (no FK — a dispatch write must never fail because
-- of a missing/racy correlation).
CREATE TABLE dispatches (
  id                      UUID PRIMARY KEY,
  request_id              TEXT NOT NULL,
  resolution_request_id   TEXT,
  created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  target_service          TEXT,
  operation               TEXT,
  http_status             INT,
  outcome                 TEXT,
  downstream_id           TEXT,
  downstream_response     JSONB,
  error_detail            JSONB
);

CREATE UNIQUE INDEX idx_dispatches_request_id ON dispatches (request_id);
CREATE INDEX idx_dispatches_resolution_request_id ON dispatches (resolution_request_id);
CREATE INDEX idx_dispatches_created_at ON dispatches (created_at);
CREATE INDEX idx_dispatches_target_service ON dispatches (target_service);
CREATE INDEX idx_dispatches_operation ON dispatches (operation);
CREATE INDEX idx_dispatches_downstream_id ON dispatches (downstream_id);
