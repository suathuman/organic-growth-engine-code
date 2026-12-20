SET search_path = oge, public;
DROP TABLE oge.order_reconciliations;
ALTER TABLE oge.orders DROP CONSTRAINT orders_store_tb_fk, DROP COLUMN store_id, DROP COLUMN order_name, DROP COLUMN source_updated_at, DROP COLUMN presentment_currency, DROP COLUMN attribution_source, DROP COLUMN reconciled_at;
DROP FUNCTION oge.resolve_store(text);
DROP TABLE oge.store_connections;
