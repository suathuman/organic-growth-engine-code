-- O9 (owner chat 2026-12-02): an owner-delegated release approval is a permission scope with operation 'approve_release'
-- (principal = the delegated approver principal; expiring, one-way revocable — 0007 scope_guard). It records an OWNER decision, so only the
-- operator role may create one: the worker role (oge_app) cannot delegate approval to anyone, itself included. The delegated approver still needs
-- its own registered Ed25519 key and the oge_approver role to sign (0038), and signs only what the critic passed and preflight finds READY.
SET search_path = oge, public;
CREATE POLICY p_release_delegation_operator_only ON oge.permission_scopes AS RESTRICTIVE FOR INSERT
  WITH CHECK (oge.scope_strict(tenant_id, brand_id) AND (operation <> 'approve_release' OR oge.operator_session()));
