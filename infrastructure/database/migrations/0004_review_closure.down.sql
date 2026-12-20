-- Reverts 0004. Data in api_idempotency is dropped only by an explicit operator down; a backup is taken first by the runner.
SET search_path = oge, public;
DROP TABLE oge.api_idempotency;
DROP INDEX oge.outbox_one_effect_per_reservation;
DROP INDEX oge.publications_dispatched;
ALTER TABLE oge.publications DROP COLUMN dispatched_at;
ALTER TABLE oge.capability_registry DROP COLUMN paid_partnership_label_supported;

DROP POLICY p_scope ON oge.budget_reservations;
CREATE POLICY p_scope ON oge.budget_reservations USING (oge.scope_ok(tenant_id, NULL)) WITH CHECK (oge.scope_ok(tenant_id, NULL));
DROP POLICY p_read ON oge.budget_accounts; DROP POLICY p_insert ON oge.budget_accounts; DROP POLICY p_update ON oge.budget_accounts;
CREATE POLICY p_scope ON oge.budget_accounts USING (oge.scope_ok(tenant_id, NULL)) WITH CHECK (oge.scope_ok(tenant_id, NULL));
DROP TRIGGER t_reservation_brand ON oge.budget_reservations; DROP FUNCTION oge.reservation_brand();
DROP TRIGGER t_budget_guard ON oge.budget_accounts; DROP FUNCTION oge.budget_account_guard();
ALTER TABLE oge.budget_reservations DROP COLUMN brand_id;
ALTER TABLE oge.budget_accounts DROP COLUMN brand_id;

DROP POLICY p_read ON oge.evidence_records; DROP POLICY p_write ON oge.evidence_records;
CREATE POLICY p_scope ON oge.evidence_records USING (oge.scope_ok(tenant_id, brand_id)) WITH CHECK (oge.scope_ok(tenant_id, brand_id));
DO $$ DECLARE t text; col text; BEGIN
  FOREACH t IN ARRAY ARRAY['brands','brand_markets','products','product_claims','media_assets','account_registry','capability_registry',
    'permission_scopes','jobs','outbox','publication_manifests','approvals','publications','actor_runs','research_inventory','audit_events','api_tokens']
  LOOP
    col := CASE WHEN t = 'brands' THEN 'id' ELSE 'brand_id' END;
    EXECUTE format('DROP POLICY p_scope ON oge.%I', t);
    EXECUTE format('CREATE POLICY p_scope ON oge.%I USING (oge.scope_ok(tenant_id, %s)) WITH CHECK (oge.scope_ok(tenant_id, %s))', t, col, col);
  END LOOP;
END $$;
DROP FUNCTION oge.scope_strict(uuid, uuid);

DROP TRIGGER t_claim_evidence ON oge.product_claims; DROP FUNCTION oge.check_claim_evidence();
ALTER TABLE oge.research_segments DROP CONSTRAINT research_segments_inv_t_fk;
ALTER TABLE oge.post_snapshots DROP CONSTRAINT post_snapshots_run_t_fk;
ALTER TABLE oge.raw_records DROP CONSTRAINT raw_records_run_t_fk;
ALTER TABLE oge.budget_ledger DROP CONSTRAINT budget_ledger_reservation_t_fk;
ALTER TABLE oge.budget_reservations DROP CONSTRAINT budget_reservations_leaf_t_fk;
ALTER TABLE oge.budget_accounts DROP CONSTRAINT budget_accounts_parent_t_fk;
ALTER TABLE oge.research_inventory DROP CONSTRAINT research_inventory_brand_tb_fk;
ALTER TABLE oge.actor_runs DROP CONSTRAINT actor_runs_reservation_t_fk, DROP CONSTRAINT actor_runs_registry_t_fk, DROP CONSTRAINT actor_runs_brand_tb_fk;
ALTER TABLE oge.outbox DROP CONSTRAINT outbox_reservation_t_fk, DROP CONSTRAINT outbox_brand_tb_fk;
ALTER TABLE oge.jobs DROP CONSTRAINT jobs_brand_tb_fk;
ALTER TABLE oge.publications DROP CONSTRAINT publications_manifest_tb_fk;
ALTER TABLE oge.approvals DROP CONSTRAINT approvals_scope_tb_fk, DROP CONSTRAINT approvals_manifest_tb_fk;
ALTER TABLE oge.capability_registry DROP CONSTRAINT capability_account_tb_fk;
ALTER TABLE oge.product_claims DROP CONSTRAINT product_claims_product_tb_fk;
ALTER TABLE oge.research_inventory DROP CONSTRAINT research_inventory_ti_key;
ALTER TABLE oge.actor_runs DROP CONSTRAINT actor_runs_ti_key;
ALTER TABLE oge.actor_registry DROP CONSTRAINT actor_registry_ti_key;
ALTER TABLE oge.budget_reservations DROP CONSTRAINT budget_reservations_ti_key;
ALTER TABLE oge.budget_accounts DROP CONSTRAINT budget_accounts_ti_key;
ALTER TABLE oge.permission_scopes DROP CONSTRAINT permission_scopes_tbi_key;
ALTER TABLE oge.publication_manifests DROP CONSTRAINT publication_manifests_tbi_key;
ALTER TABLE oge.account_registry DROP CONSTRAINT account_registry_tbi_key;
ALTER TABLE oge.products DROP CONSTRAINT products_tbi_key;
