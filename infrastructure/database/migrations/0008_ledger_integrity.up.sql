-- Audit M-3: ledger integrity. One provider usage record settles at most one reservation; the exact actual amount is
-- stored so replays must match it exactly (no "different amount, same ref" success).
SET search_path = oge, public;
ALTER TABLE oge.budget_reservations ADD COLUMN actual_minor bigint CHECK (actual_minor IS NULL OR actual_minor >= 0);
CREATE UNIQUE INDEX budget_reservations_one_usage_ref ON oge.budget_reservations (tenant_id, provider_usage_ref) WHERE provider_usage_ref IS NOT NULL;
