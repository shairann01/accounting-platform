-- 023_phase1_accounting.sql
-- Phase 1 of the audit fixes (docs/audit/PHASE-1-PLAN.md): payment arrangements between co-owners, refunds and
-- chargebacks, decisions on held Airbnb lines, revised Airbnb payouts, and trust protections checked by the database.

-- ---------------------------------------------------------------------------
-- One owner's payment may use another owner's money only with a recorded arrangement for that home.
-- ---------------------------------------------------------------------------
CREATE TABLE payment_arrangement (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id uuid NOT NULL,
  payee_party_id uuid NOT NULL,          -- who receives the payment
  on_behalf_of_party_id uuid NOT NULL,   -- whose balance it may also settle
  valid_from date NOT NULL,
  valid_to date,
  evidence text NOT NULL CHECK (length(btrim(evidence)) BETWEEN 3 AND 300),
  authorized_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  ended_by text,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id),
  FOREIGN KEY (tenant_id, payee_party_id) REFERENCES party (tenant_id, id),
  FOREIGN KEY (tenant_id, on_behalf_of_party_id) REFERENCES party (tenant_id, id),
  CHECK (payee_party_id <> on_behalf_of_party_id),
  CHECK (valid_to IS NULL OR valid_to >= valid_from),
  EXCLUDE USING gist (tenant_id WITH =, property_id WITH =, payee_party_id WITH =, on_behalf_of_party_id WITH =,
                      daterange(valid_from, valid_to) WITH &&)
);

-- ---------------------------------------------------------------------------
-- Refunds, chargebacks and kept cancellation fees on stays paid outside Airbnb (Airbnb's come in its own file).
-- ---------------------------------------------------------------------------
CREATE TABLE stay_adjustment (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  reservation_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('REFUND','CHARGEBACK','CANCELLATION_FEE')),
  state text NOT NULL DEFAULT 'FINAL' CHECK (state IN ('FINAL','OPEN','WON','LOST')),
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  borne_by text NOT NULL CHECK (borne_by IN ('SHARED','OWNER','LUMINA')),  -- for a kept fee: who it belongs to
  on_date date NOT NULL,
  settled_on date,                      -- the day a chargeback was won or lost
  guesty_payout_minor bigint,           -- Guesty's payout when this was recorded, to notice a refund counted twice
  note text NOT NULL CHECK (length(btrim(note)) BETWEEN 3 AND 300),
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  voided_by text,
  voided_at timestamptz,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, reservation_id) REFERENCES reservation (tenant_id, id),
  CHECK ((kind = 'CHARGEBACK') = (state <> 'FINAL')),
  CHECK (settled_on IS NULL OR settled_on >= on_date)
);
CREATE INDEX stay_adjustment_reservation ON stay_adjustment (tenant_id, reservation_id);

-- ---------------------------------------------------------------------------
-- A person's decision on one Airbnb payout line the books hold in suspense. The line's facts are kept with it, so a
-- decision never carries over to a different line after a revised file.
-- ---------------------------------------------------------------------------
CREATE TABLE payout_line_decision (
  tenant_id uuid NOT NULL,
  payout_id uuid NOT NULL,
  line_no int NOT NULL,
  line_kind text NOT NULL,
  confirmation_code text,
  amount_minor bigint NOT NULL,
  goes_to text NOT NULL CHECK (goes_to IN ('SHARED','OWNER','LUMINA')),
  note text CHECK (length(note) <= 300),
  decided_by text NOT NULL,
  decided_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, payout_id, line_no),
  FOREIGN KEY (tenant_id, payout_id) REFERENCES ota_payout (tenant_id, id)
);

-- Money leaving trust to a guest or a card company: a new choice when sorting bank lines.
ALTER TABLE bank_line_decision DROP CONSTRAINT bank_line_decision_treatment_check;
ALTER TABLE bank_line_decision ADD CONSTRAINT bank_line_decision_treatment_check CHECK (treatment IN (
  'OWNER_PAYMENT','HOME_EXPENSE','LUMINA_TAKEN','TAX_PAYMENT','DEPOSIT_REFUND','GUEST_REFUND','BOOKING_MONEY','OWNER_FUNDS_IN','LUMINA_IN'));
-- bank_rule has no such list; the app checks its treatments (bank/rules.ts).

-- ---------------------------------------------------------------------------
-- Revised Airbnb payouts. raw_object keeps every version of the file's payout; the working row is replaced only by
-- revise_ota_payout, which archives the old row and lines first.
-- ---------------------------------------------------------------------------
CREATE TABLE ota_payout_revision (
  tenant_id uuid NOT NULL,
  payout_id uuid NOT NULL,
  revision int NOT NULL,
  payout jsonb NOT NULL,
  lines jsonb NOT NULL,
  replaced_by_raw_object_id uuid NOT NULL,
  replaced_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, payout_id, revision),
  FOREIGN KEY (tenant_id, payout_id) REFERENCES ota_payout (tenant_id, id)
);
CREATE TRIGGER ota_payout_revision_immutable BEFORE UPDATE OR DELETE ON ota_payout_revision
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

DROP TRIGGER ota_payout_immutable ON ota_payout;
CREATE OR REPLACE FUNCTION ota_payout_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'IMMUTABLE: DELETE on ota_payout is not allowed' USING ERRCODE = 'P0001';
  END IF;
  IF COALESCE(current_setting('app.payout_revision', true), '') = OLD.id::text THEN RETURN NEW; END IF;
  -- Outside a revision only an unknown destination account may be filled in.
  IF OLD.financial_account_id IS NULL AND (to_jsonb(NEW) - 'financial_account_id') = (to_jsonb(OLD) - 'financial_account_id') THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'IMMUTABLE: a landed payout only changes through a revised export' USING ERRCODE = 'P0001';
END $$;
CREATE TRIGGER ota_payout_guard BEFORE UPDATE OR DELETE ON ota_payout FOR EACH ROW EXECUTE FUNCTION ota_payout_guard();
GRANT UPDATE (financial_account_id) ON ota_payout TO lumina_app;

CREATE OR REPLACE FUNCTION ota_payout_line_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF COALESCE(current_setting('app.payout_revision', true), '') = OLD.payout_id::text THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'IMMUTABLE: DELETE on ota_payout_line is not allowed' USING ERRCODE = 'P0001';
  END IF;
  IF (to_jsonb(NEW) - ARRAY['reservation_id','property_id','operating_model','match_method'])
     IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['reservation_id','property_id','operating_model','match_method']) THEN
    RAISE EXCEPTION 'IMMUTABLE: only the match of a payout line may change' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END $$;

-- Archives the current row and lines, then updates the row and clears its lines (the importer inserts the new ones in the
-- same transaction). The app role cannot delete or rewrite payouts except through this function.
CREATE OR REPLACE FUNCTION revise_ota_payout(p_payout uuid, p_raw uuid, p jsonb) RETURNS int
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE t uuid := app_tenant_id(); rev int; cur ota_payout;
BEGIN
  IF t IS NULL THEN RAISE EXCEPTION 'No tenant'; END IF;
  SELECT * INTO cur FROM ota_payout WHERE tenant_id = t AND id = p_payout FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Payout not found'; END IF;
  IF NOT EXISTS (SELECT 1 FROM raw_object n JOIN raw_object o ON o.tenant_id = n.tenant_id AND o.provider = n.provider
                   AND o.object_type = n.object_type AND o.provider_object_id = n.provider_object_id
                 WHERE n.tenant_id = t AND n.id = p_raw AND o.id = cur.raw_object_id AND n.version > o.version) THEN
    RAISE EXCEPTION 'A payout can only be revised by a newer version of itself';
  END IF;
  SELECT coalesce(max(revision), 0) + 1 INTO rev FROM ota_payout_revision WHERE tenant_id = t AND payout_id = p_payout;
  INSERT INTO ota_payout_revision (tenant_id, payout_id, revision, payout, lines, replaced_by_raw_object_id)
    SELECT t, p_payout, rev, to_jsonb(cur),
           coalesce((SELECT jsonb_agg(to_jsonb(l) ORDER BY l.line_no) FROM ota_payout_line l WHERE l.tenant_id = t AND l.payout_id = p_payout), '[]'::jsonb), p_raw;
  PERFORM set_config('app.payout_revision', p_payout::text, true);
  DELETE FROM ota_payout_line WHERE tenant_id = t AND payout_id = p_payout;
  UPDATE ota_payout SET
      payout_date = (p->>'payoutDate')::date, arriving_date = (p->>'arrivingDate')::date, currency = p->>'currency',
      paid_out_minor = (p->>'paidOutMinor')::bigint, fast_pay_fee_minor = (p->>'fastPayFeeMinor')::bigint,
      items_total_minor = (p->>'itemsTotalMinor')::bigint, ties = (p->>'ties')::boolean,
      destination_instrument = p->>'instrument', destination_last4 = p->>'last4',
      financial_account_id = (p->>'financialAccountId')::uuid, raw_object_id = p_raw
    WHERE tenant_id = t AND id = p_payout;
  PERFORM set_config('app.payout_revision', '', true);
  RETURN rev;
END $$;
REVOKE ALL ON FUNCTION revise_ota_payout(uuid, uuid, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION revise_ota_payout(uuid, uuid, jsonb), ota_payout_guard() TO lumina_app;

-- ---------------------------------------------------------------------------
-- Trust protections, checked when the transaction commits.
--  1. No entry may leave an owner's account (funds, reserves, pending payouts) overdrawn.
--  2. Trust cash may go below zero only through a real bank line, which is a fact and can't be refused.
-- An entry that reduces an existing overdraft is always allowed.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION trust_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE role text; bal numeric; net numeric; who text;
BEGIN
  SELECT system_role INTO role FROM account WHERE tenant_id = NEW.tenant_id AND id = NEW.account_id;
  IF role IN ('owner_funds','owner_reserves','owner_payouts_pending') AND NEW.amount_minor > 0 THEN
    SELECT sum(amount_minor) INTO net FROM journal_line
      WHERE tenant_id = NEW.tenant_id AND entry_id = NEW.entry_id AND account_id = NEW.account_id AND party_id = NEW.party_id;
    IF net <= 0 THEN RETURN NULL; END IF;
    SELECT sum(amount_minor) INTO bal FROM journal_line
      WHERE tenant_id = NEW.tenant_id AND account_id = NEW.account_id AND party_id = NEW.party_id;
    IF bal > 0 THEN
      SELECT display_name INTO who FROM party WHERE tenant_id = NEW.tenant_id AND id = NEW.party_id;
      RAISE EXCEPTION 'TRUST_GUARD: this would take $% more from % than they have in trust', to_char(bal / 100, 'FM999999990.00'), who
        USING ERRCODE = 'P0001';
    END IF;
  ELSIF role IN ('trust_cash','trust_cash_deposits') AND NEW.amount_minor < 0 THEN
    IF EXISTS (SELECT 1 FROM journal_entry e JOIN business_event b ON b.tenant_id = e.tenant_id AND b.id = e.business_event_id
                WHERE e.tenant_id = NEW.tenant_id AND e.id = NEW.entry_id AND b.originating_source = 'bank') THEN RETURN NULL; END IF;
    SELECT sum(amount_minor) INTO bal FROM journal_line WHERE tenant_id = NEW.tenant_id AND account_id = NEW.account_id;
    IF bal < 0 THEN
      RAISE EXCEPTION 'TRUST_GUARD: this would take the trust account $% below zero', to_char(-bal / 100, 'FM999999990.00') USING ERRCODE = 'P0001';
    END IF;
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER trust_guard AFTER INSERT ON journal_line
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION trust_guard();
GRANT EXECUTE ON FUNCTION trust_guard() TO lumina_app;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['payment_arrangement','stay_adjustment','payout_line_decision','ota_payout_revision']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_tenant_id()) WITH CHECK (tenant_id = app_tenant_id())', t);
  END LOOP;
END $$;
GRANT SELECT, INSERT ON payment_arrangement, stay_adjustment, payout_line_decision TO lumina_app;
GRANT SELECT ON ota_payout_revision TO lumina_app;
GRANT UPDATE (valid_to, ended_by) ON payment_arrangement TO lumina_app;
GRANT UPDATE (state, borne_by, settled_on, voided_by, voided_at) ON stay_adjustment TO lumina_app;
GRANT UPDATE (line_kind, confirmation_code, amount_minor, goes_to, note, decided_by, decided_at) ON payout_line_decision TO lumina_app;
GRANT DELETE ON payout_line_decision TO lumina_app;
