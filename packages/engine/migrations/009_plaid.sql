-- 009_plaid.sql
-- Read-only bank feed through Plaid (Transactions and Balance only; Plaid can never move money here).
-- Access tokens are stored encrypted (AES-256-GCM, key from LUMINA_SECRET_KEY), never in plain text.

CREATE TABLE plaid_item (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  environment text NOT NULL CHECK (environment IN ('sandbox','production')),
  item_id text NOT NULL,
  institution_name text,
  access_token_enc bytea NOT NULL,
  cursor text,
  last_synced_at timestamptz,
  connected_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, environment, item_id)
);

CREATE TABLE plaid_account (
  tenant_id uuid NOT NULL,
  plaid_item_id uuid NOT NULL,
  account_id text NOT NULL,
  mask text,
  name text,
  subtype text,
  financial_account_id uuid,            -- NULL until it matches a known account (by last 4 and type)
  current_balance_minor bigint,
  available_balance_minor bigint,
  balance_as_of timestamptz,
  PRIMARY KEY (tenant_id, account_id),
  FOREIGN KEY (tenant_id, plaid_item_id) REFERENCES plaid_item (tenant_id, id),
  FOREIGN KEY (tenant_id, financial_account_id) REFERENCES financial_account (tenant_id, id)
);

-- A bank line can come from a statement, Plaid, or both: Plaid's id is attached to the statement line when they agree.
ALTER TABLE bank_transaction ADD COLUMN provider_txn_id text;
CREATE UNIQUE INDEX bank_transaction_provider_txn ON bank_transaction (tenant_id, provider_txn_id) WHERE provider_txn_id IS NOT NULL;
GRANT UPDATE (provider_txn_id) ON bank_transaction TO lumina_app;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['plaid_item','plaid_account']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_tenant_id()) WITH CHECK (tenant_id = app_tenant_id())', t);
    EXECUTE format('GRANT SELECT, INSERT ON %I TO lumina_app', t);
  END LOOP;
END $$;
GRANT UPDATE (cursor, last_synced_at, institution_name, access_token_enc) ON plaid_item TO lumina_app;
GRANT UPDATE (mask, name, subtype, financial_account_id, current_balance_minor, available_balance_minor, balance_as_of) ON plaid_account TO lumina_app;
