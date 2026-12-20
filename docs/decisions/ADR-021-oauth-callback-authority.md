# ADR-021 — Authority of the OAuth callback (who confirms `oauth_consent`)

Status: accepted (2026-11-29). Related: ADR-018 (RLS/threat model), ADR-022 (Guardian signer), migrations 0025 (operator role), 0028.

## Context
Onboarding plans contain an assisted step `oauth_consent`. By design (0025) only the `oge_operator` DB role may confirm assisted steps:
a production agent must never be able to claim "the human consented". The OAuth redirect, however, is the human's own browser
action; making the human additionally click "confirm" in a second UI adds friction without adding evidence. At the same time the
callback is served by an OGE process that otherwise runs as `oge_app`.

## Decision
The callback handler confirms the waiting `oauth_consent` step through the **operator pool**, for exactly one statement
(`confirmAssistedStep(..., 'oauth_consent', 'oauth-callback', ...)`), and only after ALL of the following hold:

1. **Signed, single-use, expiring state.** `state = payload.HMAC-SHA256` (key in Keychain, injected), binding tenant, brand, platform,
   provider, run, account, purpose, expiry and a 128-bit nonce. The DB stores only `sha256(nonce)`; consumption is an atomic
   `UPDATE ... WHERE status='pending' AND expires_at > now` **before** any provider call (replay/second tab never reaches the exchange).
   The row is re-compared with the signed payload (defence in depth). A guard trigger makes the row identity immutable and single-use.
2. **A provider code exchange that cannot succeed without the human's consent**, with PKCE S256 where the provider supports it
   (verifier derived as `HMAC(key, nonce)`, never stored). Providers without PKCE (Meta, Instagram Login) rely on state + single-use code.
3. **Provider readback decides identity.** Account id, handle and owner come from what the provider returns for the issued token
   (`/me/accounts`, `channels?mine`, `user/info`), never from callback parameters. Reauthorization must return the *registered* subject
   (else `subject_mismatch`, grant revoked, nothing stored). Granted scopes are read back and compared with the requested ones;
   a shortfall is never confirmed (`WAIT_USER`/`RECONNECT` with reason).
4. **Ownership is a Guardian fact (ADR-022).** The callback does not create `owner` evidence. The Guardian re-reads the provider with its
   own role/key and attests; only then `transitionAccount` moves the account to `OAUTH_CONNECTED`.
5. Loopback listener only; no bearer is possible on a browser redirect, so the callback runs on its **own** listener
   (`buildOAuthCallbackServer`), not on the bearer-protected REST server. Responses are fixed texts; `req.url` (which carries the code)
   is never logged; `Cache-Control: no-store`, `Referrer-Policy: no-referrer`.

The operator pool is resolved lazily. If it is unavailable (locked admin keychain) the tokens stay stored, the consent is reported
`operator_unavailable`/`pending` and `resumePendingConsents` retries later; the step is never forged by another role.

## Consequences
- A compromised `oge_app` process cannot confirm consent: it lacks the operator role, and cannot produce a valid state without the
  Keychain state key or a provider code without a real consent.
- Residual risk: the machine's own browser session — whoever completes the provider login at the redirect *is* treated as the human.
  Mitigation: dedicated OGE browser profiles (workspace.ts), short state TTL, brand-bound state. A login-CSRF cookie binding (start hop)
  was considered and deferred: PKCE already defeats code injection where supported; Meta providers rely on state alone.
- Secrets: tokens only in Keychain (versioned refs, never overwritten); DB holds `keychain:oge/...` references; superseded refs stay until
  an operator purges them (the project never deletes).

## Addendum: other paths that reach the operator role
- **`resumePendingConsents`** (worker `account_discovery`, and callers that retried after `operator_unavailable`/`pending`): `oauth_states` rows are
  writable by `oge_app`, so a row alone never authorizes the operator role. Before confirming, the stored grant is re-proven at the provider
  (it must still return the registered subject, `grantStillProven`). A forged row or a grant revoked meanwhile confirms nothing.
- **`selectAccount`** (human picks one of several provider-visible accounts): candidates are re-read from the provider with the stored grant;
  a chosen id that is not among them is refused; ownership still goes through the Guardian. It confirms consent through the same single statement.
- **Which process holds the operator pool:** whichever process runs the callback listener (`buildOAuthCallbackServer`) or the worker kinds
  `account_discovery`; both are local loopback processes of the operator's Mac that resolve `pg/oge_operator` lazily from the (admin) keychain.
  `oge_app`-only processes (REST API, other workers) are constructed WITHOUT an operator pool and cannot confirm anything.
- **Stray grants:** when the consenting identity is not the registered subject the grant is not stored. Provider-side revocation is OFF by default
  (`revokeStrayGrants`) because Meta's `DELETE /me/permissions` revokes the user's whole app grant and would kill their other healthy connections;
  it is never attempted for Meta. The unstored token expires on its own (residual, low).
