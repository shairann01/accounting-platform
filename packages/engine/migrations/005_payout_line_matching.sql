-- 005_payout_line_matching.sql
-- A payout line's evidence never changes, but who it belongs to can be filled in later (for example once a
-- person says which home an unknown Airbnb listing is). Only the match columns may change.
ALTER TABLE ota_payout_line ADD COLUMN match_method text;  -- confirmation_code | listing_title_alias

DROP TRIGGER ota_payout_line_immutable ON ota_payout_line;
CREATE OR REPLACE FUNCTION ota_payout_line_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'IMMUTABLE: DELETE on ota_payout_line is not allowed' USING ERRCODE = 'P0001';
  END IF;
  IF (to_jsonb(NEW) - ARRAY['reservation_id','property_id','operating_model','match_method'])
     IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['reservation_id','property_id','operating_model','match_method']) THEN
    RAISE EXCEPTION 'IMMUTABLE: only the match of a payout line may change' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER ota_payout_line_guard BEFORE UPDATE OR DELETE ON ota_payout_line
  FOR EACH ROW EXECUTE FUNCTION ota_payout_line_guard();
GRANT EXECUTE ON FUNCTION ota_payout_line_guard() TO lumina_app;
GRANT UPDATE (reservation_id, property_id, operating_model, match_method) ON ota_payout_line TO lumina_app;
UPDATE ota_payout_line SET match_method = 'confirmation_code' WHERE reservation_id IS NOT NULL;
