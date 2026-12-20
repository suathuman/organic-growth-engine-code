SET search_path = oge, public;
ALTER TABLE oge.api_idempotency DROP CONSTRAINT api_idempotency_token_t_fk;
ALTER TABLE oge.api_idempotency ADD CONSTRAINT api_idempotency_token_id_fkey FOREIGN KEY (token_id) REFERENCES oge.api_tokens(id);
ALTER TABLE oge.api_tokens DROP CONSTRAINT api_tokens_ti_key;
ALTER TABLE oge.post_snapshots      ADD CONSTRAINT post_snapshots_actor_run_id_fkey FOREIGN KEY (actor_run_id) REFERENCES oge.actor_runs(id);
ALTER TABLE oge.research_segments   ADD CONSTRAINT research_segments_inventory_id_fkey FOREIGN KEY (inventory_id) REFERENCES oge.research_inventory(id);
ALTER TABLE oge.raw_records         ADD CONSTRAINT raw_records_actor_run_id_fkey FOREIGN KEY (actor_run_id) REFERENCES oge.actor_runs(id);
ALTER TABLE oge.actor_runs          ADD CONSTRAINT actor_runs_actor_registry_id_fkey FOREIGN KEY (actor_registry_id) REFERENCES oge.actor_registry(id);
ALTER TABLE oge.publications        ADD CONSTRAINT publications_tenant_id_manifest_id_fkey FOREIGN KEY (tenant_id, manifest_id) REFERENCES oge.publication_manifests(tenant_id, id);
ALTER TABLE oge.approvals           ADD CONSTRAINT approvals_tenant_id_manifest_id_fkey FOREIGN KEY (tenant_id, manifest_id) REFERENCES oge.publication_manifests(tenant_id, id),
                                    ADD CONSTRAINT approvals_tenant_id_scope_id_fkey FOREIGN KEY (tenant_id, scope_id) REFERENCES oge.permission_scopes(tenant_id, id);
ALTER TABLE oge.budget_ledger       ADD CONSTRAINT budget_ledger_reservation_id_fkey FOREIGN KEY (reservation_id) REFERENCES oge.budget_reservations(id);
ALTER TABLE oge.budget_reservations ADD CONSTRAINT budget_reservations_leaf_account_id_fkey FOREIGN KEY (leaf_account_id) REFERENCES oge.budget_accounts(id);
ALTER TABLE oge.budget_accounts     ADD CONSTRAINT budget_accounts_parent_id_fkey FOREIGN KEY (parent_id) REFERENCES oge.budget_accounts(id);
ALTER TABLE oge.capability_registry ADD CONSTRAINT capability_registry_tenant_id_account_id_fkey FOREIGN KEY (tenant_id, account_id) REFERENCES oge.account_registry(tenant_id, id);
ALTER TABLE oge.product_claims      ADD CONSTRAINT product_claims_tenant_id_product_id_fkey FOREIGN KEY (tenant_id, product_id) REFERENCES oge.products(tenant_id, id);
