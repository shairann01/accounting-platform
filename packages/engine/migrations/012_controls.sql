-- 012_controls.sql
-- Security deposits, owner reserves, owner bank-change holds, payout-run approvals and app settings.
-- All of these are records of people's decisions. None of them moves money.

-- A person's decision about a guest's security deposit: refunded, kept, or partly kept (damage).
CREATE TABLE deposit_decision (
  tenant_id uuid NOT NULL,
  reservation_id uuid NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('REFUNDED','KEPT','PARTLY_KEPT')),
  kept_minor bigint NOT NULL DEFAULT 0 CHECK (kept_minor >= 0),
  note text,
  decided_by text NOT NULL,
  decided_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, reservation_id),
  FOREIGN KEY (tenant_id, reservation_id) REFERENCES reservation (tenant_id, id)
);

-- How much of each managed home's money stays in trust as a reserve (repairs, supplies). History is kept by valid_from.
CREATE TABLE owner_reserve (
  tenant_id uuid NOT NULL,
  property_id uuid NOT NULL,
  valid_from date NOT NULL,
  target_minor bigint NOT NULL CHECK (target_minor >= 0),
  set_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, property_id, valid_from, created_at),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id)
);

-- An owner told us their bank changed. Only the bank's name and last 4 digits are kept here; the full number lives
-- with the payment provider. Payouts to that owner stay on hold until someone confirms the change by phone.
CREATE TABLE owner_bank_change (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  party_id uuid NOT NULL,
  bank_name text NOT NULL,
  last4 text NOT NULL CHECK (last4 ~ '^[0-9]{4}$'),
  recorded_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  verified_at timestamptz,
  verified_by text,
  verified_how text,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, party_id) REFERENCES party (tenant_id, id)
);

-- One person's approval of a month's payout run at a given total. If the total changes, the approval no longer counts.
CREATE TABLE payout_run_approval (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  month text NOT NULL CHECK (month ~ '^[0-9]{4}-[0-9]{2}$'),
  total_minor bigint NOT NULL,
  approver text NOT NULL,
  approved_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, month, total_minor, approver)
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['deposit_decision','owner_reserve','owner_bank_change','payout_run_approval']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_tenant_id()) WITH CHECK (tenant_id = app_tenant_id())', t);
    EXECUTE format('GRANT SELECT, INSERT ON %I TO lumina_app', t);
  END LOOP;
END $$;
GRANT UPDATE (verified_at, verified_by, verified_how) ON owner_bank_change TO lumina_app;
