CREATE TABLE IF NOT EXISTS agent_oauth.models (
  model       text        NOT NULL,
  id_hash     text        NOT NULL,
  grant_id    text,
  uid         text,
  payload     jsonb       NOT NULL,
  consumed_at timestamptz,
  expires_at  timestamptz,
  PRIMARY KEY (model, id_hash)
);
CREATE INDEX IF NOT EXISTS models_grant_id ON agent_oauth.models (grant_id);
CREATE INDEX IF NOT EXISTS models_uid ON agent_oauth.models (uid);
CREATE INDEX IF NOT EXISTS models_expires_at ON agent_oauth.models (expires_at);
CREATE TABLE IF NOT EXISTS agent_oauth.agent_grants (
  grant_id     text        PRIMARY KEY,
  user_id      uuid        NOT NULL REFERENCES better_auth."user" (id) ON DELETE CASCADE,
  client_id    text        NOT NULL,
  tenant       uuid,
  created_at   timestamptz NOT NULL,
  last_used_at timestamptz NOT NULL,
  expires_at   timestamptz NOT NULL,
  revoked_at   timestamptz
);
CREATE INDEX IF NOT EXISTS agent_grants_user_id ON agent_oauth.agent_grants (user_id);
