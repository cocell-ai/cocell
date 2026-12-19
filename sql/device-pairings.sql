BEGIN;
CREATE TABLE IF NOT EXISTS device_pairings (
  code text PRIMARY KEY,
  token_hash text NOT NULL UNIQUE,
  device_id text NOT NULL,
  device_name text NOT NULL,
  expires_at timestamptz NOT NULL,
  approved boolean NOT NULL DEFAULT false,
  claimed boolean NOT NULL DEFAULT false,
  CHECK (NOT claimed OR approved)
);
CREATE INDEX IF NOT EXISTS device_pairings_expiry ON device_pairings(expires_at);
COMMIT;
