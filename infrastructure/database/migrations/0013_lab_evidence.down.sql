SET search_path = oge, public;
DROP INDEX oge.publications_prompt_version;
ALTER TABLE oge.prompt_runs DROP CONSTRAINT prompt_runs_evidence_t_fk, DROP CONSTRAINT prompt_runs_reservation_t_fk, DROP COLUMN budget_reservation_id, DROP COLUMN evidence_id;
