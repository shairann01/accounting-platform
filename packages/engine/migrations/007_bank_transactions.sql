-- 007_bank_transactions.sql
-- Bank activity as evidence (statements now, Plaid later), and links between a channel payout and the
-- bank deposit that proves it arrived. Nothing here posts by itself.

CREATE TABLE bank_transaction (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  financial_account_id uuid NOT NULL,
  posted_on date NOT NULL,
  description text NOT NULL,
  status text NOT NULL,
  amount_minor bigint NOT NULL,            -- deposit +, withdrawal −
  balance_after_minor bigint,
  currency char(3) NOT NULL DEFAULT 'USD',
  source text NOT NULL,                     -- relay_statement | plaid
  raw_object_id uuid NOT NULL,
  -- What the other side is (filled by rules; a person can correct it).
  counterparty_kind text,                   -- AIRBNB | STRIPE | WANDER | OWN_ACCOUNT | OWNER | UNKNOWN
  counterparty_account_id uuid,
  counterparty_party_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, financial_account_id, posted_on, amount_minor, balance_after_minor),
  FOREIGN KEY (tenant_id, financial_account_id) REFERENCES financial_account (tenant_id, id),
  FOREIGN KEY (tenant_id, counterparty_account_id) REFERENCES financial_account (tenant_id, id),
  FOREIGN KEY (tenant_id, counterparty_party_id) REFERENCES party (tenant_id, id),
  FOREIGN KEY (tenant_id, raw_object_id) REFERENCES raw_object (tenant_id, id)
);

CREATE TABLE payout_bank_match (
  tenant_id uuid NOT NULL,
  ota_payout_id uuid NOT NULL,
  bank_transaction_id uuid NOT NULL,
  method text NOT NULL,                     -- exact_amount_in_window | person
  matched_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, ota_payout_id),
  UNIQUE (tenant_id, bank_transaction_id),
  FOREIGN KEY (tenant_id, ota_payout_id) REFERENCES ota_payout (tenant_id, id),
  FOREIGN KEY (tenant_id, bank_transaction_id) REFERENCES bank_transaction (tenant_id, id)
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['bank_transaction','payout_bank_match']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_tenant_id()) WITH CHECK (tenant_id = app_tenant_id())', t);
    EXECUTE format('GRANT SELECT, INSERT ON %I TO lumina_app', t);
  END LOOP;
END $$;
GRANT UPDATE (counterparty_kind, counterparty_account_id, counterparty_party_id) ON bank_transaction TO lumina_app;
GRANT DELETE ON payout_bank_match TO lumina_app;  -- a person can undo a wrong match

-- Names compare case- and spacing-insensitively ("Mike  Simms" = "Mike Simms").
CREATE OR REPLACE FUNCTION norm_name(t text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT lower(regexp_replace(btrim(t), '\s+', ' ', 'g'))
$$;
GRANT EXECUTE ON FUNCTION norm_name(text) TO lumina_app;
