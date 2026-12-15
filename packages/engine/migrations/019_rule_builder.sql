-- 019_rule_builder.sql
-- Rules people build themselves (conditions + what to do), edits to single bank lines, and a log of every change.

-- Bank rules: more conditions, splits across homes, versions instead of overwrites.
DROP INDEX IF EXISTS bank_rule_active;
ALTER TABLE bank_rule
  ADD COLUMN name text CHECK (length(name) <= 80),
  ADD COLUMN match_mode text NOT NULL DEFAULT 'LIKE' CHECK (match_mode IN ('LIKE','CONTAINS','STARTS_WITH','EXACT')),
  ADD COLUMN amount_min_minor bigint CHECK (amount_min_minor IS NULL OR amount_min_minor >= 0),
  ADD COLUMN amount_max_minor bigint CHECK (amount_max_minor IS NULL OR amount_max_minor >= 0),
  ADD COLUMN financial_account_id uuid,
  ADD COLUMN splits jsonb,               -- [{ "propertyId": uuid, "bps": int }] for a bill shared by several homes
  ADD COLUMN note text CHECK (length(note) <= 200),
  ADD COLUMN priority int NOT NULL DEFAULT 100,
  ADD COLUMN replaces uuid,              -- the earlier version this one was edited from
  ADD COLUMN deleted_at timestamptz,
  ADD COLUMN deleted_by text;
ALTER TABLE bank_rule ADD CONSTRAINT bank_rule_account_fk FOREIGN KEY (tenant_id, financial_account_id) REFERENCES financial_account (tenant_id, id);
GRANT UPDATE (retired_at, retired_by, deleted_at, deleted_by) ON bank_rule TO lumina_app;

-- A person's answer for one line can split it across homes and carry a note; it can also be taken back.
ALTER TABLE bank_line_decision ADD COLUMN splits jsonb, ADD COLUMN note text CHECK (length(note) <= 200);
GRANT UPDATE (splits, note) ON bank_line_decision TO lumina_app;
GRANT DELETE ON bank_line_decision TO lumina_app;

-- Card purchase rules: edits keep the old version.
ALTER TABLE expense_rule ADD COLUMN replaces uuid, ADD COLUMN deleted_at timestamptz, ADD COLUMN deleted_by text, ADD COLUMN name text CHECK (length(name) <= 80);
GRANT UPDATE (deleted_at, deleted_by) ON expense_rule TO lumina_app;

-- Who changed what, for rules and line answers (insert-only).
CREATE TABLE change_log (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  subject_type text NOT NULL,
  subject_id uuid NOT NULL,
  action text NOT NULL,
  detail jsonb,
  by_name text NOT NULL,
  at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX change_log_subject ON change_log (tenant_id, subject_type, subject_id, at);
ALTER TABLE change_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE change_log FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON change_log USING (tenant_id = app_tenant_id()) WITH CHECK (tenant_id = app_tenant_id());
GRANT SELECT, INSERT ON change_log TO lumina_app;
