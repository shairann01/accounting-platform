-- 001_foundation.sql
-- Phase 1 foundations: tenancy, audit, universal property identity, ingestion landing,
-- reservations (versioned business objects), ledger core with database-enforced invariants,
-- and the exception inbox.
-- Design: docs/DATABASE_SCHEMA.md, docs/ACCOUNTING_ENGINE.md, docs/INTEGRATIONS.md §5.
-- Conventions: tenant_id on every tenant table, composite (tenant_id, id) keys and FKs (X-9),
-- integer minor units for money (X-7), immutable tables guarded by triggers.

CREATE EXTENSION IF NOT EXISTS btree_gist;
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- The role the application runs as inside a tenant transaction. Row-level security applies to it.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'lumina_app') THEN
    CREATE ROLE lumina_app NOLOGIN;
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- Helpers
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION app_tenant_id() RETURNS uuid LANGUAGE sql STABLE AS $$
  SELECT NULLIF(current_setting('app.tenant_id', true), '')::uuid
$$;

CREATE OR REPLACE FUNCTION forbid_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'IMMUTABLE: % on % is not allowed; post a reversal or adjustment instead',
    TG_OP, TG_TABLE_NAME USING ERRCODE = 'P0001';
END $$;

-- ---------------------------------------------------------------------------
-- Tenancy and actors
-- ---------------------------------------------------------------------------

CREATE TABLE tenant (
  id uuid PRIMARY KEY,
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE legal_entity (
  tenant_id uuid NOT NULL REFERENCES tenant(id),
  id uuid NOT NULL,
  name text NOT NULL,
  holds_client_funds boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);

-- People and system actors. confirmed_by / approved_by columns point here.
CREATE TABLE actor (
  tenant_id uuid NOT NULL REFERENCES tenant(id),
  id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('USER','SYSTEM','RULE')),
  name text NOT NULL,
  email text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);

-- Hash-chained audit log, one chain per tenant.
CREATE TABLE audit_event (
  tenant_id uuid NOT NULL REFERENCES tenant(id),
  seq bigint NOT NULL,
  at timestamptz NOT NULL DEFAULT now(),
  actor_kind text NOT NULL,
  actor_id text NOT NULL,
  action text NOT NULL,
  object_type text NOT NULL,
  object_id text NOT NULL,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  prev_hash bytea,
  hash bytea NOT NULL,
  PRIMARY KEY (tenant_id, seq)
);

CREATE OR REPLACE FUNCTION audit_event_chain() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE last record;
BEGIN
  -- Serialize per tenant so the chain has no forks.
  PERFORM pg_advisory_xact_lock(hashtextextended('audit:' || NEW.tenant_id::text, 0));
  SELECT seq, hash INTO last FROM audit_event WHERE tenant_id = NEW.tenant_id ORDER BY seq DESC LIMIT 1;
  NEW.seq := COALESCE(last.seq, 0) + 1;
  NEW.prev_hash := last.hash;
  NEW.hash := digest(
    COALESCE(encode(last.hash, 'hex'), '') || '|' || NEW.seq || '|' || NEW.at::text || '|' ||
    NEW.actor_kind || '|' || NEW.actor_id || '|' || NEW.action || '|' || NEW.object_type || '|' ||
    NEW.object_id || '|' || NEW.detail::text, 'sha256');
  RETURN NEW;
END $$;

CREATE TRIGGER audit_event_chain BEFORE INSERT ON audit_event
  FOR EACH ROW EXECUTE FUNCTION audit_event_chain();
CREATE TRIGGER audit_event_immutable BEFORE UPDATE OR DELETE ON audit_event
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- ---------------------------------------------------------------------------
-- Parties (owners, guests, vendors, OTAs, tax authorities, landlords)
-- ---------------------------------------------------------------------------

CREATE TABLE party (
  tenant_id uuid NOT NULL REFERENCES tenant(id),
  id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('OWNER','GUEST','VENDOR','OTA','TAX_AUTHORITY','LANDLORD','ENTITY')),
  display_name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);

CREATE TABLE party_external_id (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  party_id uuid NOT NULL,
  provider text NOT NULL,
  external_type text NOT NULL,
  external_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, party_id) REFERENCES party (tenant_id, id),
  UNIQUE (tenant_id, provider, external_type, external_id)
);

-- ---------------------------------------------------------------------------
-- Universal property identity (foundational; DATABASE_SCHEMA.md §3)
-- ---------------------------------------------------------------------------

CREATE TABLE property (
  tenant_id uuid NOT NULL REFERENCES tenant(id),
  id uuid NOT NULL,
  display_name text NOT NULL,
  address jsonb,
  timezone text NOT NULL,
  parent_property_id uuid,
  status text NOT NULL CHECK (status IN ('onboarding','active','inactive','offboarded')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, parent_property_id) REFERENCES property (tenant_id, id)
);

-- Crosswalk: one row per external identifier, effective-dated, with evidence.
-- The exclusion constraint makes overlapping mappings impossible: one property per external id at a time.
CREATE TABLE property_external_id (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  property_id uuid NOT NULL,
  provider text NOT NULL,
  external_type text NOT NULL,
  external_id text NOT NULL,
  valid_from date NOT NULL,
  valid_to date,
  confirmed_by uuid NOT NULL,
  evidence jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id),
  FOREIGN KEY (tenant_id, confirmed_by) REFERENCES actor (tenant_id, id),
  CHECK (valid_to IS NULL OR valid_to > valid_from),
  EXCLUDE USING gist (
    tenant_id WITH =, provider WITH =, external_type WITH =, external_id WITH =,
    daterange(valid_from, valid_to) WITH &&)
);

CREATE TABLE property_alias (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  property_id uuid NOT NULL,
  alias text NOT NULL,
  alias_kind text NOT NULL,     -- nickname | title | address | vendor_spelling | former_name
  source text NOT NULL,
  valid_from date NOT NULL,
  valid_to date,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id),
  UNIQUE (tenant_id, property_id, alias_kind, alias, valid_from)
);

CREATE TABLE ownership (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  property_id uuid NOT NULL,
  owner_party_id uuid NOT NULL,
  share_bps integer NOT NULL CHECK (share_bps BETWEEN 1 AND 10000),
  valid_from date NOT NULL,
  valid_to date,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id),
  FOREIGN KEY (tenant_id, owner_party_id) REFERENCES party (tenant_id, id),
  EXCLUDE USING gist (tenant_id WITH =, property_id WITH =, owner_party_id WITH =,
                      daterange(valid_from, valid_to) WITH &&)
);

-- Operating model per property per period. Drives which books an event touches.
CREATE TABLE management_agreement (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  property_id uuid NOT NULL,
  legal_entity_id uuid NOT NULL,
  operating_model text NOT NULL
    CHECK (operating_model IN ('CUSTODIAL','NON_CUSTODIAL_SPLIT','NON_CUSTODIAL_INVOICE','ARBITRAGE')),
  valid_from date NOT NULL,
  valid_to date,
  confirmed_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id),
  FOREIGN KEY (tenant_id, legal_entity_id) REFERENCES legal_entity (tenant_id, id),
  FOREIGN KEY (tenant_id, confirmed_by) REFERENCES actor (tenant_id, id),
  EXCLUDE USING gist (tenant_id WITH =, property_id WITH =, daterange(valid_from, valid_to) WITH &&)
);

-- Immutable versions of contract terms (commission basis, rates, fee bearers ...).
CREATE TABLE management_agreement_terms (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  agreement_id uuid NOT NULL,
  version int NOT NULL,
  terms jsonb NOT NULL,
  terms_schema_version int NOT NULL,
  approved_by uuid NOT NULL,
  approved_at timestamptz NOT NULL,
  valid_from date NOT NULL,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, agreement_id, version),
  FOREIGN KEY (tenant_id, agreement_id) REFERENCES management_agreement (tenant_id, id),
  FOREIGN KEY (tenant_id, approved_by) REFERENCES actor (tenant_id, id)
);
CREATE TRIGGER management_agreement_terms_immutable BEFORE UPDATE OR DELETE ON management_agreement_terms
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- ---------------------------------------------------------------------------
-- Ingestion landing (INTEGRATIONS.md §5.3): immutable, versioned, content-hashed
-- ---------------------------------------------------------------------------

CREATE TABLE connection (
  tenant_id uuid NOT NULL REFERENCES tenant(id),
  id uuid NOT NULL,
  provider text NOT NULL,
  label text NOT NULL,
  mode text NOT NULL DEFAULT 'READ_ONLY' CHECK (mode IN ('READ_ONLY')),  -- no write mode exists yet
  authorized_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, provider, label)
);

CREATE TABLE sync_run (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  connection_id uuid NOT NULL,
  kind text NOT NULL,              -- backfill | incremental | webhook
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  status text NOT NULL CHECK (status IN ('RUNNING','SUCCEEDED','FAILED')),
  stats jsonb NOT NULL DEFAULT '{}'::jsonb,
  error text,
  connector_version text NOT NULL,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, connection_id) REFERENCES connection (tenant_id, id)
);

CREATE TABLE raw_object (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  provider text NOT NULL,
  object_type text NOT NULL,
  provider_object_id text NOT NULL,
  version int NOT NULL,
  previous_id uuid,
  sha256 bytea NOT NULL,
  payload jsonb NOT NULL,          -- payload as received (fields requested are chosen to exclude guest personal data)
  fetched_at timestamptz NOT NULL,
  source_channel text NOT NULL CHECK (source_channel IN ('api','webhook','file','browser','fixture')),
  sync_run_id uuid,
  connection_id uuid,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, provider, object_type, provider_object_id, version),
  FOREIGN KEY (tenant_id, previous_id) REFERENCES raw_object (tenant_id, id),
  FOREIGN KEY (tenant_id, sync_run_id) REFERENCES sync_run (tenant_id, id),
  FOREIGN KEY (tenant_id, connection_id) REFERENCES connection (tenant_id, id)
);
CREATE TRIGGER raw_object_immutable BEFORE UPDATE OR DELETE ON raw_object
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- ---------------------------------------------------------------------------
-- Reservations: versioned business objects. A-1 (reservation created) posts nothing.
-- ---------------------------------------------------------------------------

CREATE TABLE reservation (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  property_id uuid,                -- NULL only while unmapped (an exception is open)
  provider text NOT NULL,
  provider_reservation_id text NOT NULL,
  confirmation_code text,
  channel text NOT NULL,           -- airbnb | vrbo | direct | booking_com | other
  check_in date,
  check_out date,
  nights int,
  status text NOT NULL,
  currency char(3) NOT NULL,
  current_version int NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, provider, provider_reservation_id),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id)
);

CREATE TABLE reservation_version (
  tenant_id uuid NOT NULL,
  reservation_id uuid NOT NULL,
  version int NOT NULL,
  raw_object_id uuid NOT NULL,
  captured_at timestamptz NOT NULL,
  status text NOT NULL,
  check_in date,
  check_out date,
  components jsonb NOT NULL,       -- [{component, amount_minor (string), currency, source_field}]
  expected_payout_minor bigint,
  settings_snapshot jsonb,         -- Guesty settingsSnapshot as of booking (deterministic recalculation)
  PRIMARY KEY (tenant_id, reservation_id, version),
  FOREIGN KEY (tenant_id, reservation_id) REFERENCES reservation (tenant_id, id),
  FOREIGN KEY (tenant_id, raw_object_id) REFERENCES raw_object (tenant_id, id)
);
CREATE TRIGGER reservation_version_immutable BEFORE UPDATE OR DELETE ON reservation_version
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- ---------------------------------------------------------------------------
-- Ledger (ACCOUNTING_ENGINE.md, DATABASE_SCHEMA.md §6)
-- ---------------------------------------------------------------------------

CREATE TABLE book (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  legal_entity_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('TRUST','OPERATING')),
  functional_currency char(3) NOT NULL,
  name text NOT NULL,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, legal_entity_id, kind),
  FOREIGN KEY (tenant_id, legal_entity_id) REFERENCES legal_entity (tenant_id, id)
);

CREATE TABLE account (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  book_id uuid NOT NULL,
  code text NOT NULL,
  name text NOT NULL,
  type text NOT NULL CHECK (type IN ('ASSET','LIABILITY','EQUITY','REVENUE','EXPENSE')),
  system_role text,
  requires_dims text[] NOT NULL DEFAULT '{}',
  is_active boolean NOT NULL DEFAULT true,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, book_id, code),
  FOREIGN KEY (tenant_id, book_id) REFERENCES book (tenant_id, id),
  CHECK (requires_dims <@ ARRAY['party','property','reservation','ownership']::text[])
);
CREATE UNIQUE INDEX account_system_role_unique ON account (tenant_id, book_id, system_role)
  WHERE system_role IS NOT NULL;

CREATE TABLE period (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  book_id uuid NOT NULL,
  starts_on date NOT NULL,
  ends_on date NOT NULL,
  state text NOT NULL CHECK (state IN ('OPEN','SOFT_CLOSED','CLOSED')),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, book_id) REFERENCES book (tenant_id, id),
  CHECK (ends_on >= starts_on),
  EXCLUDE USING gist (tenant_id WITH =, book_id WITH =, daterange(starts_on, ends_on, '[]') WITH &&)
);

CREATE TABLE business_event (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  type text NOT NULL,
  occurred_at timestamptz NOT NULL,
  subject_type text NOT NULL,
  subject_id text NOT NULL,
  idempotency_key text NOT NULL,
  inputs_hash bytea NOT NULL,
  inputs jsonb NOT NULL,
  explanation jsonb,
  originating_source text NOT NULL,
  actor_kind text NOT NULL CHECK (actor_kind IN ('RULE','USER','SYSTEM')),  -- never AI
  actor_id text NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, idempotency_key)
);
CREATE TRIGGER business_event_immutable BEFORE UPDATE OR DELETE ON business_event
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

CREATE TABLE journal_entry (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  business_event_id uuid NOT NULL,
  posting_date date NOT NULL,          -- the date the entry is booked in (after closed-period roll-forward)
  natural_date date NOT NULL,          -- the date the event belongs to
  posting_rule text NOT NULL,          -- rule id@version, or MANUAL
  kind text NOT NULL CHECK (kind IN ('STANDARD','ADJUSTMENT','REVERSAL','OPENING','CLOSING')),
  stream_key text,                     -- desired-state (diff posting) stream this entry belongs to
  reverses_entry_id uuid,
  prior_period_adjustment boolean NOT NULL DEFAULT false,
  memo text,
  posted_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, business_event_id) REFERENCES business_event (tenant_id, id),
  FOREIGN KEY (tenant_id, reverses_entry_id) REFERENCES journal_entry (tenant_id, id),
  CHECK (posting_date >= natural_date OR kind = 'OPENING')
);
CREATE INDEX journal_entry_stream ON journal_entry (tenant_id, stream_key) WHERE stream_key IS NOT NULL;
CREATE UNIQUE INDEX journal_entry_single_reversal ON journal_entry (tenant_id, reverses_entry_id)
  WHERE reverses_entry_id IS NOT NULL;

CREATE TABLE journal_line (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  entry_id uuid NOT NULL,
  line_no int NOT NULL,
  book_id uuid NOT NULL,
  account_id uuid NOT NULL,
  amount_minor bigint NOT NULL CHECK (amount_minor <> 0),  -- debit +, credit -
  currency char(3) NOT NULL,
  party_id uuid,
  property_id uuid,
  ownership_id uuid,
  reservation_id uuid,
  component text,
  settlement_group_id uuid,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, entry_id, line_no),
  FOREIGN KEY (tenant_id, entry_id) REFERENCES journal_entry (tenant_id, id),
  FOREIGN KEY (tenant_id, book_id) REFERENCES book (tenant_id, id),
  FOREIGN KEY (tenant_id, account_id) REFERENCES account (tenant_id, id),
  FOREIGN KEY (tenant_id, party_id) REFERENCES party (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id),
  FOREIGN KEY (tenant_id, ownership_id) REFERENCES ownership (tenant_id, id),
  FOREIGN KEY (tenant_id, reservation_id) REFERENCES reservation (tenant_id, id)
);
CREATE INDEX journal_line_account ON journal_line (tenant_id, account_id);
CREATE INDEX journal_line_entry ON journal_line (tenant_id, entry_id);
CREATE INDEX journal_line_party ON journal_line (tenant_id, party_id) WHERE party_id IS NOT NULL;
CREATE INDEX journal_line_property ON journal_line (tenant_id, property_id) WHERE property_id IS NOT NULL;

CREATE TRIGGER journal_entry_immutable BEFORE UPDATE OR DELETE ON journal_entry
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
CREATE TRIGGER journal_line_immutable BEFORE UPDATE OR DELETE ON journal_line
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
-- TRUNCATE bypasses row triggers; block it too.
CREATE TRIGGER journal_line_no_truncate BEFORE TRUNCATE ON journal_line
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_mutation();
CREATE TRIGGER journal_entry_no_truncate BEFORE TRUNCATE ON journal_entry
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_mutation();

-- Per-line checks at insert: account belongs to the line's book, required dimensions present,
-- book's period for the posting date exists and is open.
CREATE OR REPLACE FUNCTION journal_line_check() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE acc record; p record; e record; d text;
BEGIN
  SELECT * INTO acc FROM account WHERE tenant_id = NEW.tenant_id AND id = NEW.account_id;
  IF acc.book_id <> NEW.book_id THEN
    RAISE EXCEPTION 'LEDGER: account % does not belong to book %', acc.code, NEW.book_id;
  END IF;
  IF NOT acc.is_active THEN
    RAISE EXCEPTION 'LEDGER: account % is inactive', acc.code;
  END IF;
  FOREACH d IN ARRAY acc.requires_dims LOOP
    IF (d = 'party' AND NEW.party_id IS NULL) OR (d = 'property' AND NEW.property_id IS NULL)
       OR (d = 'reservation' AND NEW.reservation_id IS NULL) OR (d = 'ownership' AND NEW.ownership_id IS NULL) THEN
      RAISE EXCEPTION 'LEDGER: account % requires dimension %', acc.code, d;
    END IF;
  END LOOP;
  SELECT * INTO e FROM journal_entry WHERE tenant_id = NEW.tenant_id AND id = NEW.entry_id;
  SELECT * INTO p FROM period
    WHERE tenant_id = NEW.tenant_id AND book_id = NEW.book_id
      AND e.posting_date BETWEEN starts_on AND ends_on;
  IF p IS NULL THEN
    RAISE EXCEPTION 'LEDGER: no period covers % for book %', e.posting_date, NEW.book_id;
  END IF;
  IF p.state = 'CLOSED' THEN
    RAISE EXCEPTION 'LEDGER: period % to % is CLOSED', p.starts_on, p.ends_on;
  END IF;
  IF p.state = 'SOFT_CLOSED' AND COALESCE(current_setting('app.allow_soft_closed', true), '') <> 'on' THEN
    RAISE EXCEPTION 'LEDGER: period % to % is SOFT_CLOSED; close permission required', p.starts_on, p.ends_on;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER journal_line_check BEFORE INSERT ON journal_line
  FOR EACH ROW EXECUTE FUNCTION journal_line_check();

-- Balance: every entry sums to zero per book and currency, checked at COMMIT.
CREATE OR REPLACE FUNCTION journal_entry_balanced() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE bad record;
BEGIN
  SELECT book_id, currency, SUM(amount_minor) AS s INTO bad
    FROM journal_line WHERE tenant_id = NEW.tenant_id AND entry_id = NEW.entry_id
    GROUP BY book_id, currency HAVING SUM(amount_minor) <> 0 LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'LEDGER: entry % is unbalanced by % % in book %', NEW.entry_id, bad.s, bad.currency, bad.book_id;
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER journal_entry_balanced AFTER INSERT ON journal_line
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION journal_entry_balanced();

-- An entry must have lines. Checked at COMMIT.
CREATE OR REPLACE FUNCTION journal_entry_has_lines() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM journal_line WHERE tenant_id = NEW.tenant_id AND entry_id = NEW.id) THEN
    RAISE EXCEPTION 'LEDGER: entry % has no lines', NEW.id;
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER journal_entry_has_lines AFTER INSERT ON journal_entry
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION journal_entry_has_lines();

-- Period state can only move forward through the close workflow (no silent reopen).
CREATE OR REPLACE FUNCTION period_transition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.starts_on <> OLD.starts_on OR NEW.ends_on <> OLD.ends_on OR NEW.book_id <> OLD.book_id THEN
    RAISE EXCEPTION 'LEDGER: period dates and book cannot change';
  END IF;
  IF OLD.state = 'CLOSED' AND NEW.state <> 'CLOSED'
     AND COALESCE(current_setting('app.allow_period_reopen', true), '') <> 'on' THEN
    RAISE EXCEPTION 'LEDGER: reopening a CLOSED period requires the reopen workflow';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER period_transition BEFORE UPDATE ON period
  FOR EACH ROW EXECUTE FUNCTION period_transition();
CREATE TRIGGER period_no_delete BEFORE DELETE ON period
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- ---------------------------------------------------------------------------
-- Exception inbox
-- ---------------------------------------------------------------------------

CREATE TABLE exception (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  kind text NOT NULL,
  severity text NOT NULL CHECK (severity IN ('INFO','LOW','MEDIUM','HIGH','CRITICAL')),
  property_id uuid,
  subject_type text NOT NULL,
  subject_id text NOT NULL,
  amount_at_risk_minor bigint,
  title text NOT NULL,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL CHECK (status IN ('OPEN','RESOLVED','DISMISSED')),
  dedupe_key text NOT NULL,
  opened_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  resolution jsonb,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id)
);
-- At most one OPEN exception per dedupe key, so re-running a sync never duplicates the inbox.
CREATE UNIQUE INDEX exception_open_dedupe ON exception (tenant_id, dedupe_key) WHERE status = 'OPEN';

-- ---------------------------------------------------------------------------
-- Row-level security (second layer behind composite keys) and grants
-- ---------------------------------------------------------------------------

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'legal_entity','actor','audit_event','party','party_external_id','property','property_external_id',
    'property_alias','ownership','management_agreement','management_agreement_terms','connection','sync_run',
    'raw_object','reservation','reservation_version','book','account','period','business_event',
    'journal_entry','journal_line','exception']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_tenant_id()) WITH CHECK (tenant_id = app_tenant_id())', t);
    EXECUTE format('GRANT SELECT, INSERT ON %I TO lumina_app', t);
  END LOOP;
END $$;

-- Mutable tables get UPDATE; immutable ledger/evidence tables never get UPDATE or DELETE.
GRANT UPDATE ON property, reservation, exception, sync_run, period, account, party TO lumina_app;
GRANT SELECT ON tenant TO lumina_app;
GRANT USAGE ON SCHEMA public TO lumina_app;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO lumina_app;
