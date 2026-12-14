-- Personal sign-ins for the Lumina team. Passwords are stored only as scrypt hashes; a person sets their own
-- password from a one-time setup link (only its SHA-256 is stored). Nobody is ever deleted: people are turned off.
CREATE TABLE app_user (
  tenant_id uuid NOT NULL REFERENCES tenant (id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  username text NOT NULL CHECK (username ~ '^[a-z0-9_-]{2,30}$'),
  display_name text NOT NULL CHECK (length(display_name) BETWEEN 1 AND 60),
  role text NOT NULL CHECK (role IN ('ADMIN', 'MEMBER')),
  password_hash text,
  password_set_at timestamptz,
  setup_token_hash text,
  setup_expires_at timestamptz,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  disabled_at timestamptz,
  disabled_by text,
  last_sign_in_at timestamptz,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, username)
);
CREATE UNIQUE INDEX app_user_setup_token ON app_user (setup_token_hash) WHERE setup_token_hash IS NOT NULL;

ALTER TABLE app_user ENABLE ROW LEVEL SECURITY;
ALTER TABLE app_user FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app_user USING (tenant_id = app_tenant_id()) WITH CHECK (tenant_id = app_tenant_id());
GRANT SELECT, INSERT ON app_user TO lumina_app;
GRANT UPDATE (display_name, role, password_hash, password_set_at, setup_token_hash, setup_expires_at, disabled_at, disabled_by, last_sign_in_at)
  ON app_user TO lumina_app;
