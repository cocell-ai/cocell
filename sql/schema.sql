BEGIN;
CREATE TABLE devices (
  id text PRIMARY KEY,
  role text NOT NULL CHECK (role IN ('normal', 'admin')),
  token_hash text UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz,
  revoked_at timestamptz,
  CHECK ((token_hash IS NULL) = (revoked_at IS NOT NULL))
);
COMMIT;
