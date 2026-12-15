-- Paying people through Ramp Bill Pay. The app prepares each payment, people approve it here, and only then can it be
-- handed to Ramp (one bill per payment, paid by ACH from the chosen bank account). Live sending is off unless the
-- deployment sets RAMP_PAYMENTS_LIVE=on, and until one small test payment has gone through, only a test payment can
-- be sent. Bank numbers never live here: payees are linked to a Ramp vendor and one of its bank accounts in Ramp.

-- Who a payee is in Ramp. payee_kind/payee_key: PARTY (an owner, party id), VENDOR (vendor id), TEAM (teammate name,
-- lower case), CLEANER (cleaner id).
CREATE TABLE payee_link (
  tenant_id uuid NOT NULL,
  payee_kind text NOT NULL CHECK (payee_kind IN ('PARTY','VENDOR','TEAM','CLEANER')),
  payee_key text NOT NULL CHECK (length(payee_key) <= 120),
  ramp_vendor_id text NOT NULL CHECK (length(ramp_vendor_id) <= 80),
  ramp_vendor_name text CHECK (length(ramp_vendor_name) <= 200),
  ramp_vendor_account_id text NOT NULL CHECK (length(ramp_vendor_account_id) <= 80),
  ramp_vendor_contact_id text CHECK (length(ramp_vendor_contact_id) <= 80),
  account_label text CHECK (length(account_label) <= 120),   -- e.g. "Chase …1234" as Ramp shows it
  linked_by text NOT NULL,
  linked_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, payee_kind, payee_key)
);

-- Which Ramp Bill Pay bank account pays from each of our accounts (the trust account for owner payouts, the operating
-- account for bills, reimbursements and cleaners), plus the test-payment gate.
CREATE TABLE payment_setting (
  tenant_id uuid PRIMARY KEY,
  ramp_entity_id text CHECK (length(ramp_entity_id) <= 80),
  trust_source_id text CHECK (length(trust_source_id) <= 80),
  trust_source_label text CHECK (length(trust_source_label) <= 120),
  operating_source_id text CHECK (length(operating_source_id) <= 80),
  operating_source_label text CHECK (length(operating_source_label) <= 120),
  test_passed_at timestamptz,
  test_payment_id uuid,
  updated_by text,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE payment (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  kind text NOT NULL CHECK (kind IN ('OWNER_PAYOUT','BILL','REIMBURSEMENT','CLEANER')),
  source_ref text NOT NULL CHECK (length(source_ref) <= 200),  -- month for payouts, expense id, run id, ...
  payee_kind text NOT NULL CHECK (payee_kind IN ('PARTY','VENDOR','TEAM','CLEANER')),
  payee_key text NOT NULL,
  payee_name text NOT NULL CHECK (length(payee_name) <= 200),
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  pay_from text NOT NULL CHECK (pay_from IN ('TRUST','OPERATING')),
  memo text NOT NULL CHECK (length(memo) <= 200),
  is_test boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','APPROVED','SENT','PAID','FAILED','CANCELLED')),
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  approved_by text, approved_at timestamptz,
  approved2_by text, approved2_at timestamptz,
  sent_by text, sent_at timestamptz,
  ramp_bill_id text,
  ramp_request jsonb,          -- exactly what was sent to Ramp
  ramp_status text,
  last_error text CHECK (length(last_error) <= 500),
  paid_at timestamptz,
  cancelled_by text, cancelled_at timestamptz, cancel_reason text CHECK (length(cancel_reason) <= 200),
  PRIMARY KEY (tenant_id, id)
);
CREATE UNIQUE INDEX payment_once ON payment (tenant_id, kind, source_ref, payee_kind, payee_key) WHERE status <> 'CANCELLED' AND NOT is_test;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['payee_link','payment_setting','payment']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_tenant_id()) WITH CHECK (tenant_id = app_tenant_id())', t);
    EXECUTE format('GRANT SELECT, INSERT ON %I TO lumina_app', t);
  END LOOP;
END $$;
GRANT UPDATE (ramp_vendor_id, ramp_vendor_name, ramp_vendor_account_id, ramp_vendor_contact_id, account_label, linked_by, linked_at) ON payee_link TO lumina_app;
GRANT DELETE ON payee_link TO lumina_app;
GRANT UPDATE (ramp_entity_id, trust_source_id, trust_source_label, operating_source_id, operating_source_label, test_passed_at, test_payment_id, updated_by, updated_at) ON payment_setting TO lumina_app;
GRANT UPDATE (amount_minor, memo, status, approved_by, approved_at, approved2_by, approved2_at, sent_by, sent_at, ramp_bill_id, ramp_request, ramp_status, last_error, paid_at, cancelled_by, cancelled_at, cancel_reason) ON payment TO lumina_app;
