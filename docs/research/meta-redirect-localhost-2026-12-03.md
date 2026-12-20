# Meta Facebook Login: http loopback redirect URI (blocker 4), 2026-12-03

Question: does Facebook Login / Facebook Login for Business accept `http://localhost` (or `http://127.0.0.1:55471`) redirect URIs for an app in development, so that OGE's loopback callback works without hosting?

## What the official documentation says (fetched 2026-12-03)
- Login Security, "Lock Down Your Facebook App Settings": "**Enforce HTTPS**. This setting requires HTTPS for OAuth Redirects, and it requires and Facebook JavaScript SDK calls that return or require an access token are only from HTTPS pages. All new apps created as of March 2018 have this setting on by default ..." https://developers.facebook.com/documentation/facebook-login/security (markdown view: https://developers.secure.facebook.com/documentation/facebook-login/security.md)
- Same page, "Enable Strict Mode": "requiring an exact match from your Valid OAuth redirect URIs list ... also won't allow any extra query parameters"; "Use HTTPS ... On October 6, 2018, all apps will be required to use HTTPS."
- Facebook Login for Business: https://developers.facebook.com/documentation/facebook-login/facebook-login-for-business : no localhost or http exception; the login dialog takes `config_id` (OGE currently sends the classic `scope`; Meta says "although scope can still be included, we recommend that you do not use it").
- Manual login flow: https://developers.facebook.com/documentation/facebook-login/guides/advanced/manual-flow : the redirect URI must be in "Valid OAuth redirect URIs"; the only non-https example is the desktop webview `https://www.facebook.com/connect/login_success.html` (itself https).
- Fetched with curl (read-only, no login) and grepped case-insensitively for "localhost": the Login Security (.md view), Manual Flow, Facebook Login for Business, Login for the Web, enabling-https, app-modes, get-long-lived, access-tokens, debug page and Explorer page (11 files): **no occurrence**. The Stack Overflow text below comes from search-result snippets only, not from a fetched page.

## Community evidence (not official, conflicting)
- Stack Overflow 52712047 ("facebook login on localhost without https"): one answer says http `localhost` still works "while your app is still in development mode"; a later note says "2021 update: Facebook do not allow localhost over HTTP any more ... despite their blog post and the literal Facebook developer console assuring you that they allow localhost over HTTP by default".
- Note that `localhost` is not `127.0.0.1`; no source speaks about the numeric loopback.

## Finding
Documented: Enforce HTTPS and Strict Mode. Not documented: any localhost/loopback exception. Community reports conflict. Treat loopback as **unproven**: try it first (the dashboard rejects or accepts it on save, free, one minute); if rejected, use the token-import fallback (needs no hosting, no payment).

## Path 1: loopback redirect (default OGE flow)
Register exactly `http://127.0.0.1:55471/oauth/callback/meta_facebook` under Facebook Login (for Business) > Valid OAuth Redirect URIs, then `POST /v1/oauth/authorize` for facebook and for instagram with `"provider":"meta_facebook"`.

## Path 2: token import (implemented: `scripts/token-import.ts`, `engines/account-manager/token-import.ts`)
1. Owner generates a USER token in Graph API Explorer (https://developers.facebook.com/tools/explorer, OGE app selected, publish permissions) and pastes it into the hidden prompt of `security add-generic-password -s oge -a oauth/import/<label> -w`.
2. OGE reads only `oauth/import/*` slots. `GET /debug_token?input_token=...` (Authorization: Bearer `<app-id>|<app-secret>`) must show: `is_valid`, `app_id` = our client id, `type` = USER, not expiring within 2 minutes, publish scopes covered. Reference: https://developers.secure.facebook.com/documentation/facebook-login/guides/advanced/manual-flow (Inspecting Access Tokens).
3. `--apply`: `GET oauth/access_token?grant_type=fb_exchange_token` (long-lived user token, about 60 days; https://developers.secure.facebook.com/documentation/facebook-login/guides/access-tokens/get-long-lived), debug_token again (same user), then the same binding path as an OAuth callback (Keychain refs, Page token from `/me/accounts`, Guardian ownership attestation) and an audit row. The token is never printed, logged or put in argv/env.
Limits: long-lived user tokens last about 60 days and `refresh` re-exchanges them (existing refresh job); Page tokens derived from a long-lived user token do not expire.
