SET search_path = oge, public;
DROP INDEX oge.budget_reservations_one_usage_ref;
ALTER TABLE oge.budget_reservations DROP COLUMN actual_minor;
