# ADR-024 — Privileged acts are bound to roles and processes, not to session variables

Status: accepted (2026-12-01) · DIRECTIVE-004 item 2 (WP-1) · Migrations 0035, 0036 · Builds on ADR-018 (threat model), ADR-021
(OAuth callback authority) and ADR-022 (Guardian signer).
Closes: security review 2026-11-30 Sec-H2, M1, M2, L2; re-audit H-NEW-1. Prelive H4: the success link only (0036); the brief gate and
the asset provenance chain are closed by ADR-026 (0037).

## Context
Under ADR-018's threat model a compromised `oge_app` process (worker, API, MCP) can set its own GUCs (`app.tenant_id`,
`app.brand_id`). Every check that only reads those GUCs is therefore scoping, never a privilege boundary. Several acts still relied
on them, and one process held a privileged role it did not need.

## Decisions
1. **Sec-H2 (0035).** The acts a production process must never perform are bound to the `oge_operator` ROLE (`operator_session()`
   = GUC scope AND role membership). The app role also loses the table privilege, so a forged scope gets "permission denied", not
   0 rows. The acts are:
   - clearing a stop (`stops` UPDATE);
   - changing a tenant;
   - writing policy versions;
   - registering a store connection (where webhook secrets resolve).

   Raising a stop stays open to the app because it is protective. Routine worker writes (prompt lab, fx, disclosure verifier,
   actor discovery) keep `tenant_session()` as scoping. Actor adoption and approval were already trigger- and role-bound
   (0023, 0027).
2. **M1 (0035).** `create_tenant` is a bootstrap act: owner/operator only. `scripts/create-tenant.ts` runs as the operator.
3. **M2 (0035).** `post_ownership(platform, ref, my_account)` answers `mine | other | unknown`; it never returns an id.
   - The caller-scope check is explicit. Inside a SECURITY DEFINER function RLS does not narrow the owner's view; the new test
     proved that brand A could otherwise ask on behalf of brand B.
   - Malformed manifests are skipped by a regex guard before the uuid cast.
   - The old id-returning function is no longer executable by the app. It is not dropped: nothing is deleted.
4. **H-NEW-1.** Only `scripts/operator-daemon.ts` (`apps/operator/consent-daemon.ts`) holds `oge_operator`.
   - **Shared builder:** worker, API/callback and daemon build OAuth deps through one `productionOAuthDeps`. Its operator pool
     throws `OperatorRoleUnavailable` unless `{ operator: true }` is passed.
   - **Consent flow:** a consent given in the browser is stored as pending. The daemon confirms it after re-proving the grant at
     the provider.
   - **Enforcement:** a static test forbids operator pools anywhere under `apps/worker` and `apps/api`.
   - **Side effect, a real defect fixed:** the worker decoded the OAuth state key as utf8 while the callback decoded it as base64,
     so every real authorization would have failed `invalid_state`.
5. **H4 (0036).** Generation success is a Guardian act. Only `oge_guardian` may move a job into `SUCCEEDED`.
   - **What the Guardian checks:** `GuardianService.completeGeneration(jobId)` reads the provider status with the Guardian's own
     adapter, downloads the outputs itself and requires a sha256 + size match with the assets the worker stored. Only then does
     it record success with the provider-reported cost and an audit row.
   - **Socket:** the op carries identifiers only.
   - **Without a Guardian:** the job waits in `RUNNING` with `remote_status='succeeded_awaiting_guardian'` (fail closed).
6. **L2.** Storage Guardian reserve overrides can never go below a floor (SSD 5 GiB, internal 2 GiB). Every override is appended to
   `daten/logs/storage-guardian-overrides.log`.

## Residual (stated, not hidden)
- **C1b (admin keychain) is still BLOCKED on the user (OPS-KC).** Until it exists, the operator, Guardian and owner credentials sit
  in the same login keychain as the app's. The role and process separation above is real in the database and in code, but a
  same-uid attacker can still read those secrets.
- **Failed and cancelled generations still record their cost from the worker's provider read.** A compromised worker can
  under-report spend on failures. Binding it the same way is a follow-up; the impact is budget accuracy, not content provenance.
- **The Guardian daemon has no production generation readback bound yet.** It comes with the production generation adapter (HF-04,
  WP-8). Until then generation cannot complete in production at all (fail closed).

## Evidence
- `tests/security/role-bound-privileges.test.ts` and `tests/security/operator-isolation.test.ts`.
- `tests/security/generation-guardian.test.ts` and `tests/unit/storage-guardian.test.ts` (L2).
- The updated `audit-hardening`, `tasks`, `shopify-orders`, `community-ingest` and `oauth-flow` suites.
- Every test that completes a generation goes through a Guardian.
