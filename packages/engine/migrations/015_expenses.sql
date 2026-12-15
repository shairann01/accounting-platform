-- 015_expenses.sql
-- Spending, receipts, work orders, owner charges and the owner billing check.
-- Records and postings only: nothing here pays anyone or changes Guesty.

-- Who Lumina buys from, under a clean name (card statements say "HOMEDEPOT #4471").
CREATE TABLE vendor (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  name_key text NOT NULL,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, name_key)
);

-- A receipt file (photo or PDF), kept in the database. At most 6 MB.
CREATE TABLE receipt (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  file_name text NOT NULL,
  mime text NOT NULL CHECK (mime IN ('image/jpeg','image/png','image/webp','image/heic','image/heif','application/pdf')),
  bytes bytea NOT NULL CHECK (octet_length(bytes) <= 6291456),
  sha256 text NOT NULL,
  uploaded_by text NOT NULL,
  uploaded_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);

-- A job at a home: labor plus the materials bought for it, billed to the owner as one charge.
CREATE TABLE work_order (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  number integer NOT NULL,
  property_id uuid NOT NULL,
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 120),
  done_on date,
  done_by text,
  labor_minutes integer NOT NULL DEFAULT 0 CHECK (labor_minutes >= 0),
  labor_rate_minor bigint NOT NULL DEFAULT 0 CHECK (labor_rate_minor >= 0),
  note text,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  voided_at timestamptz,
  voided_by text,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, number),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id)
);

-- One purchase or charge Lumina made (card, Lumina bank, or someone's own money).
CREATE TABLE expense (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  source text NOT NULL CHECK (source IN ('MANUAL','CARD_FILE','RECEIPT_LINK')),
  source_ref text,
  spent_on date NOT NULL,
  merchant text NOT NULL CHECK (length(merchant) BETWEEN 1 AND 120),
  amount_minor bigint NOT NULL CHECK (amount_minor <> 0),
  paid_from text NOT NULL CHECK (paid_from IN ('LUMINA_CARD','LUMINA_BANK','PERSONAL')),
  card_last4 text CHECK (card_last4 ~ '^[0-9]{4}$'),
  vendor_id uuid,
  category text,
  allocation text CHECK (allocation IN ('BUSINESS','PROPERTY','MIXED')),
  note text,
  receipt_id uuid,
  no_receipt_reason text,
  receipt_token_hash text,
  receipt_token_expires_at timestamptz,
  rule_id uuid,
  duplicate_of uuid,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  approved_by text,
  approved_at timestamptz,
  voided_by text,
  voided_at timestamptz,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, vendor_id) REFERENCES vendor (tenant_id, id),
  FOREIGN KEY (tenant_id, receipt_id) REFERENCES receipt (tenant_id, id)
);
CREATE UNIQUE INDEX expense_source_ref ON expense (tenant_id, source, source_ref) WHERE source_ref IS NOT NULL;
CREATE UNIQUE INDEX expense_receipt_token ON expense (receipt_token_hash) WHERE receipt_token_hash IS NOT NULL;

-- How an expense is split: one line per home (or the business), each with its own amount.
CREATE TABLE expense_split (
  tenant_id uuid NOT NULL,
  expense_id uuid NOT NULL,
  line_no integer NOT NULL CHECK (line_no BETWEEN 1 AND 20),
  property_id uuid,
  amount_minor bigint NOT NULL,
  owner_billable boolean NOT NULL DEFAULT false,
  work_order_id uuid,
  note text,
  PRIMARY KEY (tenant_id, expense_id, line_no),
  FOREIGN KEY (tenant_id, expense_id) REFERENCES expense (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id),
  FOREIGN KEY (tenant_id, work_order_id) REFERENCES work_order (tenant_id, id),
  CHECK (NOT owner_billable OR property_id IS NOT NULL)
);

-- Rules: "HOME DEPOT" → vendor The Home Depot, category Repairs, maybe a home. Learned when someone ticks Remember.
CREATE TABLE expense_rule (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  match_text text NOT NULL,
  vendor_id uuid,
  category text,
  property_id uuid,
  owner_billable boolean,
  card_last4 text,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  retired_at timestamptz,
  retired_by text,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, vendor_id) REFERENCES vendor (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id)
);
CREATE UNIQUE INDEX expense_rule_active ON expense_rule (tenant_id, match_text) WHERE retired_at IS NULL AND card_last4 IS NULL;
CREATE UNIQUE INDEX expense_rule_card ON expense_rule (tenant_id, card_last4) WHERE retired_at IS NULL AND card_last4 IS NOT NULL;

-- Markup Lumina adds to materials it bills owners for. A home's own setting beats the default; history kept by valid_from.
CREATE TABLE markup_setting (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id uuid,
  markup_bps integer NOT NULL CHECK (markup_bps BETWEEN 0 AND 10000),
  valid_from date NOT NULL,
  set_by text NOT NULL,
  set_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id)
);

-- What an owner is billed for, posted to the books (their statement). Voided, never deleted.
CREATE TABLE owner_charge (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id uuid NOT NULL,
  charge_on date NOT NULL,
  description text NOT NULL,
  cost_minor bigint NOT NULL,
  markup_minor bigint NOT NULL DEFAULT 0,
  markup_bps integer NOT NULL DEFAULT 0,
  labor_minor bigint NOT NULL DEFAULT 0,
  source_type text NOT NULL CHECK (source_type IN ('EXPENSE_SPLIT','WORK_ORDER','MANUAL')),
  source_id uuid,
  source_line integer,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  voided_by text,
  voided_at timestamptz,
  void_reason text,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id)
);
CREATE UNIQUE INDEX owner_charge_once ON owner_charge (tenant_id, source_type, source_id, coalesce(source_line, 0)) WHERE voided_at IS NULL AND source_id IS NOT NULL;

-- A person said a billing-check finding is fine ("mark OK").
CREATE TABLE owner_check_dismissal (
  tenant_id uuid NOT NULL,
  finding_key text NOT NULL,
  note text,
  dismissed_by text NOT NULL,
  dismissed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, finding_key)
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['vendor','receipt','work_order','expense','expense_split','expense_rule','markup_setting','owner_charge','owner_check_dismissal']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_tenant_id()) WITH CHECK (tenant_id = app_tenant_id())', t);
    EXECUTE format('GRANT SELECT, INSERT ON %I TO lumina_app', t);
  END LOOP;
END $$;
GRANT UPDATE (vendor_id, category, allocation, note, receipt_id, no_receipt_reason, receipt_token_hash, receipt_token_expires_at, rule_id,
  duplicate_of, approved_by, approved_at, voided_by, voided_at, paid_from, card_last4) ON expense TO lumina_app;
GRANT DELETE ON expense_split TO lumina_app; -- splits are replaced while an expense is still being coded (never after approval)
GRANT UPDATE (title, done_on, done_by, labor_minutes, labor_rate_minor, note, voided_at, voided_by) ON work_order TO lumina_app;
GRANT UPDATE (retired_at, retired_by) ON expense_rule TO lumina_app;
GRANT UPDATE (voided_by, voided_at, void_reason) ON owner_charge TO lumina_app;
GRANT DELETE ON owner_check_dismissal TO lumina_app;

-- The O4210 labor revenue account is added to each operating book by the engine when first needed (RLS hides books here).
