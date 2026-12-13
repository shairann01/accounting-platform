-- 004_payouts.sql
-- Where money lands, and what the booking channels say they sent there.
--
-- financial_account: the bank accounts and cards that payouts reach, with what each one is for.
--   Only the last four digits are kept; never full account or routing numbers.
-- ota_payout / ota_payout_line: one row per payout a channel (Airbnb first) reports, and one row per
--   item inside it. Imported from the channel's transaction export (file) as evidence. A payout is a
--   claim that money was sent; it is not proof that it arrived. Ledger postings for it wait for the bank
--   feed (cash-backed trust rule, X-8), so nothing here posts to the books by itself.
-- Guest names and contact details in the export are never stored.

CREATE TABLE financial_account (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  label text NOT NULL,
  last4 text NOT NULL CHECK (last4 ~ '^[0-9]{4}$'),
  instrument text NOT NULL CHECK (instrument IN ('CHECKING','SAVINGS','DEBIT_CARD','OTHER')),
  -- TRUST: holds owners' money. OPERATING: Lumina's own business money.
  -- PERSONAL: an individual's own account. THIRD_PARTY: belongs to someone outside Lumina.
  purpose text NOT NULL CHECK (purpose IN ('TRUST','OPERATING','PERSONAL','THIRD_PARTY')),
  legal_entity_id uuid,
  source_note text NOT NULL,       -- who said so and when
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, instrument, last4),
  FOREIGN KEY (tenant_id, legal_entity_id) REFERENCES legal_entity (tenant_id, id)
);

CREATE TABLE ota_payout (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  provider text NOT NULL,          -- airbnb
  payout_key text NOT NULL,        -- channel reference code, or a content hash when the channel gives none
  reference_code text,
  payout_date date NOT NULL,
  arriving_date date,
  currency char(3) NOT NULL,
  paid_out_minor bigint NOT NULL,
  fast_pay_fee_minor bigint NOT NULL DEFAULT 0,
  items_total_minor bigint NOT NULL,
  ties boolean NOT NULL,           -- items_total - fast_pay_fee = paid_out
  destination_instrument text NOT NULL,
  destination_last4 text,
  financial_account_id uuid,       -- NULL when the destination is not a known account (a problem is open)
  raw_object_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, provider, payout_key),
  FOREIGN KEY (tenant_id, financial_account_id) REFERENCES financial_account (tenant_id, id),
  FOREIGN KEY (tenant_id, raw_object_id) REFERENCES raw_object (tenant_id, id)
);

CREATE TABLE ota_payout_line (
  tenant_id uuid NOT NULL,
  payout_id uuid NOT NULL,
  line_no int NOT NULL,
  kind text NOT NULL,              -- Reservation, Pass Through Tot, Resolution Payout, ... as the channel names it
  confirmation_code text,
  listing_title text,
  stay_start date,
  stay_end date,
  nights int,
  amount_minor bigint NOT NULL,
  gross_minor bigint,
  service_fee_minor bigint,
  cleaning_fee_minor bigint,
  management_fee_minor bigint,
  pet_fee_minor bigint,
  channel_remitted_tax_minor bigint,
  note text,                       -- channel's description for non-reservation items (resolution ids etc.)
  -- Matching (layer 1: exact confirmation code). Filled at import; NULL when unmatched or ambiguous.
  reservation_id uuid,
  property_id uuid,
  operating_model text,
  PRIMARY KEY (tenant_id, payout_id, line_no),
  FOREIGN KEY (tenant_id, payout_id) REFERENCES ota_payout (tenant_id, id),
  FOREIGN KEY (tenant_id, reservation_id) REFERENCES reservation (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id)
);
CREATE INDEX ota_payout_line_code ON ota_payout_line (tenant_id, confirmation_code);
CREATE INDEX ota_payout_line_property ON ota_payout_line (tenant_id, property_id);

-- Payouts are evidence: once landed they never change. A corrected export lands as new raw versions.
CREATE TRIGGER ota_payout_immutable BEFORE UPDATE OR DELETE ON ota_payout
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
CREATE TRIGGER ota_payout_line_immutable BEFORE UPDATE OR DELETE ON ota_payout_line
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['financial_account','ota_payout','ota_payout_line']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_tenant_id()) WITH CHECK (tenant_id = app_tenant_id())', t);
    EXECUTE format('GRANT SELECT, INSERT ON %I TO lumina_app', t);
  END LOOP;
END $$;
-- An account's purpose can be corrected (with a new source note); nothing else about it changes.
GRANT UPDATE (purpose, label, source_note, legal_entity_id) ON financial_account TO lumina_app;
