-- Owner follow-up (owner chat 2026-12-02): "no DM link while the product is not sellable" stays, but switches on by itself when the
-- destination health sweep sees the store selling the product (structured availability on the product page). Observation columns only:
-- written by the sweep (worker), read by the router. UNKNOWN never unlocks anything (fail closed).
SET search_path = oge, public;
ALTER TABLE oge.conversion_destinations
  ADD COLUMN sellable_state text NOT NULL DEFAULT 'UNKNOWN' CHECK (sellable_state IN ('UNKNOWN','SELLABLE','NOT_SELLABLE')),
  ADD COLUMN sellable_checked_at timestamptz,
  ADD COLUMN sellable_detail text CHECK (sellable_detail IS NULL OR length(sellable_detail) <= 300);
