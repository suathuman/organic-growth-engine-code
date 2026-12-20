-- Acceptance G2: a QUARANTINED publication (effect exists exactly once, but a label / visibility / account could not be confirmed) had no consumer.
-- Resolution is a HUMAN act, enforced in the database (not by the worker):
--   * oge.publication_resolutions is append-only evidence of the operator's decision (confirm | withdraw), one per publication, insertable only by the oge_operator role;
--   * a publication may leave QUARANTINED only through the oge_operator role AND only to PUBLIC_VERIFIED / PRIVATE_VERIFIED AND only when a 'confirm' resolution exists;
--   * the outbox row of a quarantined effect likewise only moves under the operator role;
--   * 'withdraw' changes no state (nothing is deleted or rewritten): the publication stays QUARANTINED, the resolution row records that the operator took it down / rejected it.
SET search_path = oge, public;
ALTER TABLE oge.publications ADD CONSTRAINT publications_tb_id_uq UNIQUE (tenant_id, brand_id, id);
CREATE TABLE oge.publication_resolutions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL, brand_id uuid NOT NULL, publication_id uuid NOT NULL,
  decision text NOT NULL CHECK (decision IN ('confirm','withdraw')),
  evidence jsonb NOT NULL CHECK (jsonb_typeof(evidence) = 'object' AND evidence ? 'note' AND length(btrim(evidence->>'note')) >= 10),
  resolved_by text NOT NULL CHECK (length(btrim(resolved_by)) >= 2),
  previous_state text NOT NULL CHECK (previous_state = 'QUARANTINED'),
  observed_visibility text, observed_labels jsonb,
  resolved_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, publication_id),
  FOREIGN KEY (tenant_id, brand_id, publication_id) REFERENCES oge.publications(tenant_id, brand_id, id)
);
ALTER TABLE oge.publication_resolutions ENABLE ROW LEVEL SECURITY; ALTER TABLE oge.publication_resolutions FORCE ROW LEVEL SECURITY;
CREATE POLICY p_read ON oge.publication_resolutions FOR SELECT USING (oge.scope_strict(tenant_id, brand_id));
CREATE POLICY p_insert ON oge.publication_resolutions FOR INSERT WITH CHECK (oge.scope_strict(tenant_id, brand_id) AND oge.operator_session());
GRANT SELECT, INSERT ON oge.publication_resolutions TO oge_app;     -- oge_operator inherits oge_app; the policy above is what restricts INSERT to the operator role
CREATE INDEX publication_resolutions_pub ON oge.publication_resolutions (publication_id);

CREATE FUNCTION oge.quarantine_exit_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.state = 'QUARANTINED' AND NEW.state IS DISTINCT FROM OLD.state THEN
    IF NOT oge.operator_session() THEN RAISE EXCEPTION 'leaving QUARANTINED is a human act (oge_operator role)' USING ERRCODE = 'insufficient_privilege'; END IF;
    IF TG_TABLE_NAME = 'publications' AND (NEW.state NOT IN ('PUBLIC_VERIFIED','PRIVATE_VERIFIED')
        OR NOT EXISTS (SELECT 1 FROM oge.publication_resolutions r WHERE r.publication_id = NEW.id AND r.decision = 'confirm')) THEN
      RAISE EXCEPTION 'a quarantined publication is released only by a recorded operator confirmation with evidence' USING ERRCODE = 'check_violation'; END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER t_quarantine_exit BEFORE UPDATE ON oge.publications FOR EACH ROW EXECUTE FUNCTION oge.quarantine_exit_guard();
CREATE TRIGGER t_quarantine_exit BEFORE UPDATE ON oge.outbox FOR EACH ROW EXECUTE FUNCTION oge.quarantine_exit_guard();
