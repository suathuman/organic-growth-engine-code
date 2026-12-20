# ADR-028 — Console "approve all" (ACCEPTED — option a, 2026-12-03, owner approved)

Status: **ACCEPTED, option (a)**, 2026-12-03, owner approved. History: proposed same day with the decision open; the owner chose (a).
Maturity: DESIGNED + type-checked + DB-free unit tests green (`tests/unit/approver-process.test.ts`). The integration tests (`tests/integration/approve-all.test.ts`, `tests/integration/approver-process.test.ts`) are written, NOT run (the worktree has no DB). Not LIVE_VERIFIED.

## What was built
- `apps/principals/approver.ts`: `previewApproveAll` (read-only, horizon default 7 d, grouped by local day, per-item digest) and `signAllApprovalRequests`
  (strictly sequential loop over the EXISTING `signApprovalRequest`; each item keeps digest, preflight incl. caps and synthetic-media / AI-label checks;
  a refused item is skipped with its code; `request_not_open`/`request_taken` = already_handled; one `release.approve_all` audit row with actor, times, ids, results).
- API: `GET /v1/console/approve-all/preview?days=`, `POST /v1/console/approve-all/confirm` (items = job_id + digest the owner saw; Idempotency-Key; scope `release:approve`;
  tenant-wide token only; 503 `approver_not_configured` unless `buildServer(..., { approver })` is given).
- Wall panel: `apps/console/public/approve-all.js` (own module) + `#approveAllPanel` in index.html. It displays manifest values only.

## Decision (was: needed for a live button) — option (a) chosen
Approving needs the `oge_approver` DB role (0038) and the Ed25519 key from the admin keychain; the API runs on `oge_app` and "no production process holds" the key.
Wiring it makes the API process an approver (A3, security-relevant). Options: (a) a separate loopback approver process serving only these two routes;
(b) the API gets the pool + `loadKey` (reads keychain per confirm). Owner decision: **(a)**. Option (b) is rejected: the main API never gets the pool or the key.

## Not built (needs decision / larger change)
- Editing caption / time / platforms / AI label per item: a manifest is immutable and digest-signed; a change means a NEW manifest revision through release_prepare
  and re-QA, not an approval-path edit. Switching the AI label OFF for an AI-generated asset is denied by preflight (`synthetic_media_undisclosed`) and this change does not touch that.
  No override surface exists: the confirm body accepts only job_id + digest.
- Auto-selecting "all ACTIVE platforms": manifests are one platform / account each; creating more is the planner's job.
- Static allowlist now has a 4th exact path `/console/approve-all.js` (ADR-023 listed three); no data in it.
- Brief approval and QA review are different principals with per-item confirmations; deliberately not batched.

## Option (a) as built — `apps/approver/` (separate loopback process)
- `npm run approver` = `tsx apps/approver/main.ts`. Env: `OGE_APPROVER_PRINCIPAL` (required, the registered release approver), `OGE_APPROVER_PORT` (default 55472), `OGE_APPROVER_HOST` (default 127.0.0.1; anything but 127.0.0.0/8 or ::1 makes startup throw), `OGE_APPROVER_CONSOLE_ORIGIN` (CORS, default `http://127.0.0.1:$OGE_API_PORT`), `OGE_DB`, `OGE_CAS_ROOT`.
- Serves ONLY `GET /v1/console/approve-all/preview` and `POST /v1/console/approve-all/confirm`. Every other path or method (HEAD, trailing slash, static shell, `/v1/brands`, webhooks, ...) is 404 before auth, with no DB access. The handlers are the existing `registerApproveAllRoutes` and the main API's auth/idempotency core (`createApiCore`); nothing is duplicated.
- Hook order: loopback socket -> Host header (DNS rebinding) -> route allowlist -> CORS (exactly the console origin; foreign origin 403; preflight answered without a token; no credentials header) -> bearer auth (scope `release:approve`, tenant-wide token only, `Idempotency-Key` on confirm).
- DB: pool on `oge_approver` (0038; it inherits `oge_app`, so token lookup and the idempotency table work; no migration). Pool max 6 because `idempotent()` holds one connection while the batch takes another.
- Key: admin keychain `guardian/release-approver/<principal>` (same item and format as `scripts/approver.ts`), read PER CONFIRM, never cached. Startup reads it once to fail fast and discards it. A missing/locked keychain gives a clean 503 `approver_key_unavailable` before any idempotency row exists. The key, the keychain error text and PEM/DER forms are never logged or returned (unit-tested).
- Main API: `buildServer(..., { approverOrigin })` (env `OGE_APPROVER_ORIGIN`, default `http://127.0.0.1:55472`; must be literally `http://127.0.0.1:<port>`) adds exactly that origin to the console CSP `connect-src` and rewrites the `oge-approver-origin` meta tag in the served `index.html`. The main API still returns 503 `approver_not_configured` on its own copies of the routes.
- Console: `approve-all.js` calls the approver origin with its own `fetch` (`credentials: 'omit'`). Unreachable approver (network, CORS, CSP), 401, 403, 404 or 503 -> the panel stays hidden. A 401 from the approver does NOT clear the console session.
- Fix found on the way: the preview `days` query was typed `integer` while the server runs with `coerceTypes: false`, so the console's `?days=7` would have been a 400. It is now a string pattern 1..30, converted in the handler.
- Mint the console token with scope `release:approve` plus `console:read`, tenant-wide (no brand): `tsx scripts/mint-api-token.ts <tenantId> <label> console:read,release:approve` (omit brandId).
- Residual risk: the approver process runs as the owner's user and reads the keychain on demand; whoever can reach 127.0.0.1:<port> AND holds a `release:approve` tenant token can approve what the preview shows. Approval still goes only through the single-item path (digest, preflight, caps, AI-label checks).
