-- 008_booked_on.sql
-- The day a reservation was booked. Some commissions change by booking date (for example a new rate for
-- bookings made on or after a given day), so terms can be chosen by it.
ALTER TABLE reservation ADD COLUMN booked_on date;
UPDATE reservation r SET booked_on = (o.payload->>'createdAt')::timestamptz::date
  FROM reservation_version v JOIN raw_object o ON o.tenant_id=v.tenant_id AND o.id=v.raw_object_id
 WHERE v.tenant_id=r.tenant_id AND v.reservation_id=r.id AND v.version=r.current_version
   AND o.payload ? 'createdAt';
GRANT UPDATE (booked_on) ON reservation TO lumina_app;
