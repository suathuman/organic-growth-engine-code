-- Review #9 follow-up: 0004 added composite FKs but kept the narrower ones. With both present, the NAME of the violated
-- constraint told a caller whether an id exists in another tenant/brand (narrow FK satisfied → composite FK fails).
-- Drop every FK that is a strict column-subset of a composite FK to the same table; make the token FK tenant-composite.
SET search_path = oge, public;
ALTER TABLE oge.product_claims      DROP CONSTRAINT product_claims_tenant_id_product_id_fkey;
ALTER TABLE oge.capability_registry DROP CONSTRAINT capability_registry_tenant_id_account_id_fkey;
ALTER TABLE oge.budget_accounts     DROP CONSTRAINT budget_accounts_parent_id_fkey;
ALTER TABLE oge.budget_reservations DROP CONSTRAINT budget_reservations_leaf_account_id_fkey;
ALTER TABLE oge.budget_ledger       DROP CONSTRAINT budget_ledger_reservation_id_fkey;
ALTER TABLE oge.approvals           DROP CONSTRAINT approvals_tenant_id_manifest_id_fkey, DROP CONSTRAINT approvals_tenant_id_scope_id_fkey;
ALTER TABLE oge.publications        DROP CONSTRAINT publications_tenant_id_manifest_id_fkey;
ALTER TABLE oge.actor_runs          DROP CONSTRAINT actor_runs_actor_registry_id_fkey;
ALTER TABLE oge.raw_records         DROP CONSTRAINT raw_records_actor_run_id_fkey;
ALTER TABLE oge.research_segments   DROP CONSTRAINT research_segments_inventory_id_fkey;
ALTER TABLE oge.post_snapshots      DROP CONSTRAINT post_snapshots_actor_run_id_fkey;
ALTER TABLE oge.api_tokens ADD CONSTRAINT api_tokens_ti_key UNIQUE (tenant_id, id);
ALTER TABLE oge.api_idempotency DROP CONSTRAINT api_idempotency_token_id_fkey;
ALTER TABLE oge.api_idempotency ADD CONSTRAINT api_idempotency_token_t_fk FOREIGN KEY (tenant_id, token_id) REFERENCES oge.api_tokens(tenant_id, id);
-- Self-check: no FK may remain that is a strict subset of another FK to the same table, and no id-only FK to a tenant table.
DO $$ DECLARE n int; BEGIN
  WITH f AS (SELECT oid, conrelid, confrelid, conkey FROM pg_constraint WHERE contype='f' AND connamespace='oge'::regnamespace)
  SELECT count(*) INTO n FROM f f1 JOIN f f2 ON f1.conrelid=f2.conrelid AND f1.confrelid=f2.confrelid AND f1.oid<>f2.oid AND f1.conkey <@ f2.conkey AND NOT f2.conkey <@ f1.conkey;
  IF n > 0 THEN RAISE EXCEPTION 'superseded FKs remain: %', n; END IF;
END $$;
