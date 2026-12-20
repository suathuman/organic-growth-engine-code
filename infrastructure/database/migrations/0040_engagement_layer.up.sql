-- ENG-01: content objective + engagement design on briefs; share / comment / save rates as experiment outcomes; format & mechanic as experiment variables.
-- Organic reach is driven by sends/shares, saves and completion, not only views: a brief states what it is FOR (reach / consider / convert) and HOW it
-- earns engagement; learning measures exactly that.
SET search_path = oge, public;
ALTER TABLE oge.creative_briefs ADD COLUMN content_objective text NOT NULL DEFAULT 'convert' CHECK (content_objective IN ('reach','consider','convert'));
ALTER TABLE oge.creative_briefs ADD COLUMN engagement_design jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(engagement_design) = 'object');
ALTER TABLE oge.experiments DROP CONSTRAINT experiments_primary_metric_check;
ALTER TABLE oge.experiments ADD CONSTRAINT experiments_primary_metric_check CHECK (primary_metric IN ('views_48h','completion_rate_48h','orders_per_1k_views_72h','shares_per_1k_views_48h','comments_per_1k_views_48h','saves_per_1k_views_48h'));
ALTER TABLE oge.experiments DROP CONSTRAINT experiments_guardrail_metric_check;
ALTER TABLE oge.experiments ADD CONSTRAINT experiments_guardrail_metric_check CHECK (guardrail_metric IS NULL OR guardrail_metric IN ('views_48h','completion_rate_48h','orders_per_1k_views_72h','shares_per_1k_views_48h','comments_per_1k_views_48h','saves_per_1k_views_48h'));
ALTER TABLE oge.experiments DROP CONSTRAINT experiments_variable_check;
ALTER TABLE oge.experiments ADD CONSTRAINT experiments_variable_check CHECK (variable IN ('prompt_version','hook_family','edit_style','posting_window','caption_style','music','cta','content_format','engagement_mechanic','content_objective'));
