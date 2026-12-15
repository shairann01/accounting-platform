-- Batch 2: vendor bills, team reimbursements, a second approver over a set amount, cleaner pay runs and co-host
-- invoices. Everything here records decisions and posts to the books; nothing sends or moves money.

-- Bills are expenses Lumina owes but hasn't paid (Cr O2000); TEAM is a teammate's own money, owed back to them
-- (Cr O2020). Both get marked paid later, which posts the payment from the Lumina bank account.
ALTER TABLE expense DROP CONSTRAINT IF EXISTS expense_paid_from_check;
ALTER TABLE expense ADD CONSTRAINT expense_paid_from_check CHECK (paid_from IN ('LUMINA_CARD','LUMINA_BANK','PERSONAL','BILL','TEAM'));
ALTER TABLE expense DROP CONSTRAINT IF EXISTS expense_source_check;
ALTER TABLE expense ADD CONSTRAINT expense_source_check CHECK (source IN ('MANUAL','CARD_FILE','RECEIPT_LINK','BILL'));
ALTER TABLE expense
  ADD COLUMN bill_no text CHECK (length(bill_no) <= 60),
  ADD COLUMN due_on date,
  ADD COLUMN paid_for text CHECK (length(paid_for) <= 80),   -- TEAM: who is owed the money back
  ADD COLUMN first_approved_by text,                          -- over the two-person amount: the first of two approvals
  ADD COLUMN first_approved_at timestamptz,
  ADD COLUMN settled_on date,                                 -- bill paid / teammate repaid
  ADD COLUMN settled_ref text CHECK (length(settled_ref) <= 80),
  ADD COLUMN settled_by text,
  ADD COLUMN settled_at timestamptz;
ALTER TABLE expense ADD CONSTRAINT expense_team_needs_name CHECK (paid_from <> 'TEAM' OR paid_for IS NOT NULL);
CREATE UNIQUE INDEX expense_bill_no ON expense (tenant_id, vendor_id, bill_no) WHERE bill_no IS NOT NULL AND vendor_id IS NOT NULL AND voided_at IS NULL;

-- "Anything over this amount needs a second, different person to approve." Latest row wins; none means one approver.
CREATE TABLE approval_setting (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  two_people_over_minor bigint CHECK (two_people_over_minor IS NULL OR two_people_over_minor > 0),
  set_by text NOT NULL,
  set_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);

CREATE TABLE cleaner (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  name_key text NOT NULL,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, name_key)
);

-- Who cleans a home and what one turnover pays, from a date. Latest row per home wins; rate 0 with no cleaner = stopped.
CREATE TABLE cleaning_rate (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id uuid NOT NULL,
  cleaner_id uuid,
  rate_minor bigint NOT NULL CHECK (rate_minor >= 0),
  valid_from date NOT NULL,
  set_by text NOT NULL,
  set_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id),
  FOREIGN KEY (tenant_id, cleaner_id) REFERENCES cleaner (tenant_id, id),
  CHECK ((cleaner_id IS NULL) = (rate_minor = 0))
);

CREATE TABLE cleaning_run (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  number integer NOT NULL,
  period_from date NOT NULL,
  period_to date NOT NULL,             -- exclusive
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  first_approved_by text,
  first_approved_at timestamptz,
  approved_by text,
  approved_at timestamptz,
  settled_on date,
  settled_ref text CHECK (length(settled_ref) <= 80),
  settled_by text,
  settled_at timestamptz,
  voided_by text,
  voided_at timestamptz,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, number),
  CHECK (period_to > period_from)
);

CREATE TABLE cleaning_line (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  run_id uuid NOT NULL,
  reservation_id uuid,                 -- NULL for an extra line added by hand (deep clean, missed turnover)
  property_id uuid NOT NULL,
  cleaner_id uuid NOT NULL,
  cleaned_on date NOT NULL,
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  note text CHECK (length(note) <= 200),
  live boolean NOT NULL DEFAULT true,  -- false once its run is voided, so the turnover can be paid in a later run
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, run_id) REFERENCES cleaning_run (tenant_id, id),
  FOREIGN KEY (tenant_id, reservation_id) REFERENCES reservation (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id),
  FOREIGN KEY (tenant_id, cleaner_id) REFERENCES cleaner (tenant_id, id)
);
CREATE UNIQUE INDEX cleaning_line_once ON cleaning_line (tenant_id, reservation_id) WHERE reservation_id IS NOT NULL AND live;

-- What a co-hosted home's owner owes Lumina for a month: the owner charges billed to them there (and commission,
-- for homes where Lumina invoices it rather than the booking site splitting it).
CREATE TABLE cohost_invoice (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  number integer NOT NULL,
  party_id uuid NOT NULL,
  property_id uuid NOT NULL,
  month date NOT NULL CHECK (extract(day FROM month) = 1),
  lines jsonb NOT NULL,
  total_minor bigint NOT NULL CHECK (total_minor > 0),
  commission_minor bigint NOT NULL DEFAULT 0 CHECK (commission_minor >= 0),
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  sent_by text,
  sent_at timestamptz,
  settled_on date,
  settled_ref text CHECK (length(settled_ref) <= 80),
  settled_by text,
  settled_at timestamptz,
  voided_by text,
  voided_at timestamptz,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, number),
  FOREIGN KEY (tenant_id, party_id) REFERENCES party (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id)
);
-- Each owner charge and each stay's commission goes on one live invoice only (checked by the engine from lines).
CREATE INDEX cohost_invoice_owner ON cohost_invoice (tenant_id, party_id, property_id, month);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['approval_setting','cleaner','cleaning_rate','cleaning_run','cleaning_line','cohost_invoice']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_tenant_id()) WITH CHECK (tenant_id = app_tenant_id())', t);
    EXECUTE format('GRANT SELECT, INSERT ON %I TO lumina_app', t);
  END LOOP;
END $$;
GRANT UPDATE (bill_no, due_on, paid_for, first_approved_by, first_approved_at, settled_on, settled_ref, settled_by, settled_at) ON expense TO lumina_app;
GRANT UPDATE (first_approved_by, first_approved_at, approved_by, approved_at, settled_on, settled_ref, settled_by, settled_at, voided_by, voided_at) ON cleaning_run TO lumina_app;
GRANT UPDATE (live) ON cleaning_line TO lumina_app;
GRANT DELETE ON cleaning_line TO lumina_app; -- lines come off a run only while it is still a draft
GRANT UPDATE (sent_by, sent_at, settled_on, settled_ref, settled_by, settled_at, voided_by, voided_at) ON cohost_invoice TO lumina_app;

-- The O2020 reimbursements-owed account is added to each operating book by the engine when first needed.
