SET search_path = oge, public;
DROP TABLE oge.orders; DROP FUNCTION oge.order_guard();
DROP TABLE oge.prompt_runs;
ALTER TABLE oge.publications DROP CONSTRAINT publications_brief_tb_fk, DROP COLUMN creative_brief_id, DROP COLUMN prompt_version_id;
DROP TABLE oge.prompt_versions; DROP FUNCTION oge.prompt_version_guard();
DROP TABLE oge.creative_briefs; DROP FUNCTION oge.brief_guard();
DROP TRIGGER t_claim_evidence_not_synthetic ON oge.evidence_records; DROP FUNCTION oge.claim_evidence_not_synthetic();
DROP TABLE oge.product_assets; DROP FUNCTION oge.product_asset_guard();
ALTER TABLE oge.media_assets DROP CONSTRAINT media_assets_tbi_key;
