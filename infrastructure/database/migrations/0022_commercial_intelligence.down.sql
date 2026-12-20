SET search_path = oge, public;
DROP FUNCTION oge.resolve_meta_account(text, text);
DROP POLICY p_owner_resolve ON oge.account_registry;
DROP TABLE oge.store_sync_state, oge.store_sessions, oge.attribution_links, oge.attribution_codes, oge.cost_entries, oge.fx_rates, oge.order_extras, oge.order_lines;
DROP FUNCTION oge.cost_entry_guard();
DROP FUNCTION oge.order_child_guard();
ALTER TABLE oge.publications DROP CONSTRAINT publications_tbi_key;
ALTER TABLE oge.orders DROP CONSTRAINT orders_tbi_key;
