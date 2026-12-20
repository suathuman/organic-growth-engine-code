# Security regression review, migrations 0028-0034 (read-only, 2026-11-30)

Evidence: pg_proc / pg_roles / pg_auth_members / pg_policies on oge_test; migration SQL; runtime grep. No tests were run.

## Definer inventory (all owner=oge_owner, all search_path = oge, pg_temp)
create_tenant (EXECUTE: oge_app), global_stop (owner only), resolve_api_token, resolve_store, resolve_meta_account, post_owner_account (oge_app), production_cursor_sync (trigger, owner only). (1) Fixed search_path on every definer: OK (CONFIRMED).

## Roles
oge_app, oge_operator, oge_guardian, oge_owner: not super, not bypassrls. oge_backup and oge_super: bypassrls (expected). The only membership among the oge roles is oge_operator -> oge_app (inherits). oge_guardian has NOINHERIT and no memberships. oge_app cannot SET ROLE to anything (CONFIRMED).

## Findings
**H1 (high, CONFIRMED) Worker process opens an operator pool.** apps/worker/launch/main.ts:67 and apps/api/oauth-prod.ts:25 call createPool('oge_operator'). The password is read from the login keychain (ADR-022 L69-71), so a compromised worker, or anything running as the same macOS user, can read it and become operator. That is the existing H-NEW-1/C1 gap. Fix: move the operator and guardian connections into separate OS-user processes or the admin keychain, and remove the operator pool from the worker.

**H2 (high, CONFIRMED) tenant_session() is caller-forgeable.** It is app_tenant() IS NOT NULL AND app_brand() IS NULL, and both values are plain GUCs. Any oge_app session can run set_config('app.brand_id','') or set app.tenant_id to another tenant's id. Policies keyed only on tenant_session() therefore protect nothing against a compromised oge_app. They are the actor_candidates, actor_decisions, actor_evaluations and actor_registry INSERT/UPDATE policies, evidence_signers, fx_rates, policy_versions, prompt_versions, stops UPDATE, store_connections, tenants UPDATE, and disclosure_checks and disclosure_routes WITH CHECK. The same GUC forgery also bypasses brand isolation and tenant isolation. Fix: move the human and privileged acts to operator_session() or guardian_session() (role-bound). Treat the tenant and brand GUCs as an integrity-only boundary and state this in the ADR. Longer term, use a per-tenant DB role or a signed context.

**M1 (medium, CONFIRMED) create_tenant is executable by oge_app.** Any worker can create tenants without limit. Fix: restrict EXECUTE to the owner or operator role, or rate-limit it.

**M2 (medium, CONFIRMED) post_owner_account exposes another brand's data inside the tenant.** With the brand context widened, a brand-A session passing a post ref gets the account UUID of a brand-B account. That is an enumeration oracle for account ids, and for whether a post exists, within one tenant. Cross-tenant leakage: none, because the lookup filters on p.tenant_id = app_tenant(). Fix: return a boolean "mine / not mine" (a.brand_id = app_brand()), or return the id only when the brand matches.

**L1 (low, CONFIRMED) Brand-context restore is correct on every path.** set_config(..., true) is transaction-local. The restore runs in the EXCEPTION handler and on the normal path. QUERY_CANCELED is not caught by WHEN OTHERS, but the whole transaction or savepoint then aborts and the GUC reverts. Nothing else runs between the widen and the restore, so cursors and nested calls cannot see the widened value. A tenant-less caller gets NULL (t IS NULL). Residual issues:
- The function is declared STABLE but writes a GUC. Make it VOLATILE.
- Restoring '' instead of unset is harmless.
- A malformed canonical JSON, or a non-uuid accountId, raises a cast error. One bad manifest breaks the lookup for the whole tenant. Fix: use a safe cast, or wrap it so the error does not propagate.

**L2 (low) The storage guardian reserve can be lowered.** OGE_INTERNAL_RESERVE_GB is read straight from process.env (infrastructure/storage/guardian.ts:22-24). There is no log, no minimum and no production lock, so anyone who can set the environment can set it to 0. Fix: enforce a floor (for example, never below 2 GiB), log any override as an audit event, and ignore the override when NODE_ENV=production.

**Info.** resolve_api_token lets oge_app probe hashes; this needs a 256-bit preimage, so it is acceptable. production_cursor_sync is not callable directly (trigger, owner only). guardian_session() needs no tenant context. That is intended, and it is role-bound.
