-- Batch 3: supplies inventory (stock by place, used at a home, optionally billed to the owner), and vendor cleanup
-- (merging duplicate vendor names). Stock is expensed when bought (the purchase is an ordinary expense); billing an
-- owner for stock used recovers that cost the same way any owner charge does. Nothing here moves money.

ALTER TABLE owner_charge DROP CONSTRAINT IF EXISTS owner_charge_source_type_check;
ALTER TABLE owner_charge ADD CONSTRAINT owner_charge_source_type_check CHECK (source_type IN ('EXPENSE_SPLIT','WORK_ORDER','MANUAL','INVENTORY'));

ALTER TABLE vendor ADD COLUMN merged_into uuid, ADD COLUMN merged_by text, ADD COLUMN merged_at timestamptz;
ALTER TABLE vendor ADD CONSTRAINT vendor_merged_into_fk FOREIGN KEY (tenant_id, merged_into) REFERENCES vendor (tenant_id, id);
GRANT UPDATE (merged_into, merged_by, merged_at) ON vendor TO lumina_app;
GRANT UPDATE (vendor_id) ON expense_rule TO lumina_app;

CREATE TABLE inventory_item (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  name_key text NOT NULL,
  unit text NOT NULL DEFAULT 'each' CHECK (length(unit) BETWEEN 1 AND 20),
  unit_cost_minor bigint NOT NULL DEFAULT 0 CHECK (unit_cost_minor >= 0),
  reorder_at integer NOT NULL DEFAULT 0 CHECK (reorder_at >= 0),
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  retired_at timestamptz,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, name_key)
);

-- A place stock is kept: a home (property_id) or a named storage spot (garage, storage unit, car).
CREATE TABLE stock_location (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  property_id uuid,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id)
);
CREATE UNIQUE INDEX stock_location_home ON stock_location (tenant_id, property_id) WHERE property_id IS NOT NULL;
CREATE UNIQUE INDEX stock_location_name ON stock_location (tenant_id, lower(name)) WHERE property_id IS NULL;

-- Every change in stock, never edited: received (+), used (−), moved (− here, + there), or a count correction (±).
CREATE TABLE stock_move (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  item_id uuid NOT NULL,
  location_id uuid NOT NULL,
  qty integer NOT NULL CHECK (qty <> 0),
  kind text NOT NULL CHECK (kind IN ('RECEIVE','USE','MOVE','COUNT')),
  unit_cost_minor bigint NOT NULL DEFAULT 0 CHECK (unit_cost_minor >= 0),
  moved_on date NOT NULL,
  expense_id uuid,
  pair_id uuid,                      -- the other half of a move between places
  bill_owner boolean NOT NULL DEFAULT false,
  note text CHECK (length(note) <= 200),
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, item_id) REFERENCES inventory_item (tenant_id, id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES stock_location (tenant_id, id),
  FOREIGN KEY (tenant_id, expense_id) REFERENCES expense (tenant_id, id)
);
CREATE INDEX stock_move_item ON stock_move (tenant_id, item_id, location_id);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['inventory_item','stock_location','stock_move']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_tenant_id()) WITH CHECK (tenant_id = app_tenant_id())', t);
    EXECUTE format('GRANT SELECT, INSERT ON %I TO lumina_app', t);
  END LOOP;
END $$;
GRANT UPDATE (unit, unit_cost_minor, reorder_at, retired_at) ON inventory_item TO lumina_app;
