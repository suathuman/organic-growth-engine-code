SET search_path = oge, public;
DROP TRIGGER IF EXISTS t_production_cursor ON oge.creative_briefs;
DROP FUNCTION IF EXISTS oge.production_cursor_sync();
DROP TABLE IF EXISTS oge.production_cursor;
