-- 013_bank_rules.sql
-- Sorting trust bank lines the system couldn't explain, and the rules it learns from those choices.
-- Also remembers which of the person's already-provided files were loaded, so they are loaded once.

-- A person's answer for one bank line: what it was.
CREATE TABLE bank_line_decision (
  tenant_id uuid NOT NULL,
  bank_transaction_id uuid NOT NULL,
  treatment text NOT NULL CHECK (treatment IN (
    'OWNER_PAYMENT','HOME_EXPENSE','LUMINA_TAKEN','TAX_PAYMENT','DEPOSIT_REFUND',
    'BOOKING_MONEY','OWNER_FUNDS_IN','LUMINA_IN')),
  party_id uuid,
  property_id uuid,
  rule_id uuid,
  decided_by text NOT NULL,
  decided_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, bank_transaction_id),
  FOREIGN KEY (tenant_id, bank_transaction_id) REFERENCES bank_transaction (tenant_id, id),
  FOREIGN KEY (tenant_id, party_id) REFERENCES party (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id)
);

-- A rule learned from a decision: bank lines with the same description (numbers ignored) and direction get the same answer.
CREATE TABLE bank_rule (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  match_text text NOT NULL,
  direction text NOT NULL CHECK (direction IN ('IN','OUT')),
  treatment text NOT NULL,
  party_id uuid,
  property_id uuid,
  example text NOT NULL,
  learned_from uuid,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  retired_at timestamptz,
  retired_by text,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, party_id) REFERENCES party (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id)
);
CREATE UNIQUE INDEX bank_rule_active ON bank_rule (tenant_id, match_text, direction) WHERE retired_at IS NULL;

-- Files the person already gave us (kept in config/seed), loaded once.
CREATE TABLE seed_applied (
  tenant_id uuid NOT NULL,
  name text NOT NULL,
  sha256 text NOT NULL,
  result jsonb,
  applied_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, name, sha256)
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['bank_line_decision','bank_rule','seed_applied']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_tenant_id()) WITH CHECK (tenant_id = app_tenant_id())', t);
    EXECUTE format('GRANT SELECT, INSERT ON %I TO lumina_app', t);
  END LOOP;
END $$;
GRANT UPDATE (treatment, party_id, property_id, rule_id, decided_by, decided_at) ON bank_line_decision TO lumina_app;
GRANT UPDATE (retired_at, retired_by) ON bank_rule TO lumina_app;
