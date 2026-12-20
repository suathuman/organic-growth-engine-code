-- Directive 003 §5: Prompt Learning Lab evidence integrity — runs link to verified outputs, attested QA and real spend.
SET search_path = oge, public;
ALTER TABLE oge.prompt_runs
  ADD COLUMN evidence_id uuid,                 -- attested independent QA evidence about output_sha256 (human/model review)
  ADD COLUMN budget_reservation_id uuid,       -- measured cost comes from the ledger, not the caller
  ADD CONSTRAINT prompt_runs_reservation_t_fk FOREIGN KEY (tenant_id, budget_reservation_id) REFERENCES oge.budget_reservations(tenant_id, id),
  ADD CONSTRAINT prompt_runs_evidence_t_fk FOREIGN KEY (tenant_id, evidence_id) REFERENCES oge.evidence_records(tenant_id, id);
CREATE INDEX publications_prompt_version ON oge.publications (tenant_id, prompt_version_id) WHERE prompt_version_id IS NOT NULL;
