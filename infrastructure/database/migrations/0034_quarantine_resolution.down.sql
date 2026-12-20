SET search_path = oge, public;
DROP TRIGGER IF EXISTS t_quarantine_exit ON oge.outbox;
DROP TRIGGER IF EXISTS t_quarantine_exit ON oge.publications;
DROP FUNCTION IF EXISTS oge.quarantine_exit_guard();
DROP TABLE IF EXISTS oge.publication_resolutions;
ALTER TABLE oge.publications DROP CONSTRAINT IF EXISTS publications_tb_id_uq;
