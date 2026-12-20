-- Reverts 0037: drops the asset lineage table and the generation brief gate.
SET search_path = oge, public;
DROP TABLE IF EXISTS oge.asset_lineage;
DROP FUNCTION IF EXISTS oge.asset_lineage_guard();
DROP TRIGGER IF EXISTS t_brief_gate ON oge.generation_jobs;
DROP FUNCTION IF EXISTS oge.generation_brief_gate();
