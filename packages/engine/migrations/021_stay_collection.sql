-- Who the guest paid for a stay that didn't come through Airbnb. OWNER: the owner was paid directly, so the money never
-- reached Lumina's trust account; the stay shows on the statement for information only and adds nothing to what
-- Lumina owes the owner. No row = the guest paid Lumina (the default). Changing it keeps the history in change_log.
CREATE TABLE stay_collection (
  tenant_id uuid NOT NULL,
  reservation_id uuid NOT NULL,
  collected_by text NOT NULL CHECK (collected_by IN ('OWNER', 'LUMINA')),
  note text CHECK (length(note) <= 300),
  set_by text NOT NULL,
  set_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, reservation_id),
  FOREIGN KEY (tenant_id, reservation_id) REFERENCES reservation (tenant_id, id)
);
ALTER TABLE stay_collection ENABLE ROW LEVEL SECURITY;
ALTER TABLE stay_collection FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON stay_collection USING (tenant_id = app_tenant_id()) WITH CHECK (tenant_id = app_tenant_id());
GRANT SELECT, INSERT ON stay_collection TO lumina_app;
GRANT UPDATE (collected_by, note, set_by, set_at) ON stay_collection TO lumina_app;
