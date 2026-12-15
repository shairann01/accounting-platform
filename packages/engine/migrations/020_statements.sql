-- 020_statements.sql
-- Owner statements people can edit while they're drafts: extra lines (supplies, cleaning, upsells, adjustments), a note,
-- and a draft → final state. Lines that bill the owner in a month the books cover become real owner charges.
CREATE TABLE owner_statement (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id uuid NOT NULL,
  month date NOT NULL CHECK (extract(day FROM month) = 1),
  status text NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','FINAL')),
  note text CHECK (length(note) <= 1500),
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  finalized_by text,
  finalized_at timestamptz,
  final_total_minor bigint,
  reopened_by text,
  reopened_at timestamptz,
  reopen_reason text CHECK (length(reopen_reason) <= 200),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, property_id, month),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id)
);

CREATE TABLE statement_line (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  statement_id uuid NOT NULL,
  section text NOT NULL CHECK (section IN ('CARE','CLEANING','UPSELL','CREDIT','CHARGE','HELD')),
  label text NOT NULL CHECK (length(label) BETWEEN 1 AND 160),
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  line_on date,
  charge_id uuid,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  voided_by text,
  voided_at timestamptz,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, statement_id) REFERENCES owner_statement (tenant_id, id),
  FOREIGN KEY (tenant_id, charge_id) REFERENCES owner_charge (tenant_id, id)
);

-- What prints at the bottom of every statement (contact line, tagline).
CREATE TABLE statement_setting (
  tenant_id uuid PRIMARY KEY,
  footer text CHECK (length(footer) <= 300),
  tagline text CHECK (length(tagline) <= 120),
  updated_by text,
  updated_at timestamptz NOT NULL DEFAULT now()
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['owner_statement','statement_line','statement_setting']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_tenant_id()) WITH CHECK (tenant_id = app_tenant_id())', t);
    EXECUTE format('GRANT SELECT, INSERT ON %I TO lumina_app', t);
  END LOOP;
END $$;
GRANT UPDATE (status, note, finalized_by, finalized_at, final_total_minor, reopened_by, reopened_at, reopen_reason) ON owner_statement TO lumina_app;
GRANT UPDATE (voided_by, voided_at) ON statement_line TO lumina_app;
GRANT UPDATE (footer, tagline, updated_by, updated_at) ON statement_setting TO lumina_app;
