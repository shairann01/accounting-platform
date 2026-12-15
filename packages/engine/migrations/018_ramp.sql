-- Ramp card purchases pulled in read-only by the daily job (and the "Pull from Ramp now" button).
ALTER TABLE expense DROP CONSTRAINT IF EXISTS expense_source_check;
ALTER TABLE expense ADD CONSTRAINT expense_source_check CHECK (source IN ('MANUAL','CARD_FILE','RECEIPT_LINK','BILL','RAMP'));
ALTER TABLE expense
  ADD COLUMN ramp_id text CHECK (length(ramp_id) <= 64),
  ADD COLUMN ramp_link text CHECK (length(ramp_link) <= 200);
CREATE UNIQUE INDEX expense_ramp_id ON expense (tenant_id, ramp_id) WHERE ramp_id IS NOT NULL;
GRANT UPDATE (ramp_id, ramp_link) ON expense TO lumina_app;

CREATE TABLE ramp_sync (
  tenant_id uuid PRIMARY KEY,
  last_run_at timestamptz,
  last_ok_at timestamptz,
  last_error text CHECK (length(last_error) <= 300),
  last_added int NOT NULL DEFAULT 0,
  last_matched int NOT NULL DEFAULT 0,
  last_receipts int NOT NULL DEFAULT 0,
  total_seen int NOT NULL DEFAULT 0
);
ALTER TABLE ramp_sync ENABLE ROW LEVEL SECURITY;
ALTER TABLE ramp_sync FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON ramp_sync USING (tenant_id = app_tenant_id()) WITH CHECK (tenant_id = app_tenant_id());
GRANT SELECT, INSERT ON ramp_sync TO lumina_app;
GRANT UPDATE (last_run_at, last_ok_at, last_error, last_added, last_matched, last_receipts, total_seen) ON ramp_sync TO lumina_app;
