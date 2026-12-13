-- 006_books_start.sql
-- The day the books begin. Nothing dated earlier is ever posted, except the opening balances themselves,
-- which are dated on this day. Earlier data (old exports, past reservations) is kept as evidence only.
ALTER TABLE legal_entity ADD COLUMN books_start date;
GRANT UPDATE (books_start) ON legal_entity TO lumina_app;
