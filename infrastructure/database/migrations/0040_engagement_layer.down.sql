SET search_path = oge, public;
ALTER TABLE oge.experiments DROP CONSTRAINT experiments_variable_check;
ALTER TABLE oge.experiments ADD CONSTRAINT experiments_variable_check CHECK (variable IN ('prompt_version','hook_family','edit_style','posting_window','caption_style','music','cta'));
ALTER TABLE oge.experiments DROP CONSTRAINT experiments_guardrail_metric_check;
ALTER TABLE oge.experiments ADD CONSTRAINT experiments_guardrail_metric_check CHECK (guardrail_metric IS NULL OR guardrail_metric IN ('views_48h','completion_rate_48h','orders_per_1k_views_72h'));
ALTER TABLE oge.experiments DROP CONSTRAINT experiments_primary_metric_check;
ALTER TABLE oge.experiments ADD CONSTRAINT experiments_primary_metric_check CHECK (primary_metric IN ('views_48h','completion_rate_48h','orders_per_1k_views_72h'));
ALTER TABLE oge.creative_briefs DROP COLUMN engagement_design;
ALTER TABLE oge.creative_briefs DROP COLUMN content_objective;
