SET search_path = oge, public;
ALTER TABLE oge.conversion_destinations DROP COLUMN IF EXISTS sellable_detail, DROP COLUMN IF EXISTS sellable_checked_at, DROP COLUMN IF EXISTS sellable_state;
