-- Hosting on a managed Postgres (e.g. Neon): the connecting user is not a superuser there, and since
-- Postgres 16 creating a role does not by itself let you SET ROLE to it. withTenant() needs that.
DO $$
BEGIN
  BEGIN
    EXECUTE format('GRANT lumina_app TO %I WITH SET TRUE', current_user);
  EXCEPTION WHEN syntax_error THEN
    EXECUTE format('GRANT lumina_app TO %I', current_user);
  END;
END $$;

-- Provider access tokens (Guesty), encrypted, with the request history used to stay under rate limits.
-- Not tenant data and never visible to the lumina_app role.
CREATE TABLE IF NOT EXISTS provider_token_cache (
  provider text PRIMARY KEY,
  token_enc bytea,
  expires_at timestamptz,
  requested_at timestamptz[] NOT NULL DEFAULT '{}',
  updated_at timestamptz NOT NULL DEFAULT now()
);
REVOKE ALL ON provider_token_cache FROM lumina_app;
