# ADR-022 — Guardian signer: a second, independent signing principal

Status: accepted (2026-11-29), **implemented and LOCAL_VERIFIED with fake providers** · Trigger: pre-live security review
(`docs/acceptance/security-review-2026-11-28-prelive.md`, findings H1, H2, H3) · Migration `0031_guardian_signer` ·
Builds on ADR-018 (threat model), 0016/0017 (evidence signers), 0020 (release approver), 0025 (oge_operator).

## Problem
After 0025 human acts are bound to the DB role `oge_operator`. Three kinds of *machine-asserted trust* were still writable by
any production process (`oge_app`: API, worker, MCP):
- **H1** automatic brief approval: the brief decision was an HMAC whose key the verifier (production) had to hold, and the DB
  accepted any `mode='auto'` row with any signature.
- **H2** onboarding `auto` steps that assert provider facts (`ownership_readback`, `health_check`) could be set `done` with a
  forged `output` by a brand session; later steps consume `ownership_readback.subjectId`; `onboarding_runs.status` was unguarded.
- **H3** `owner` / `policy` evidence (account ownership, "auto-crosspost is off") was an unattested, brand-writable row.

## Decision
Introduce the **Guardian signer**: a separate principal with (1) its own Ed25519 key, (2) its own DB role, (3) a narrow interface
that re-derives every conclusion itself.

| Aspect | Design |
|---|---|
| Key | Ed25519, admin keychain `guardian/decision-signer` (PRIVILEGED, `keychain.ts`). Public half registered per tenant by the operator/owner role in `oge.evidence_signers` with purposes `guardian_decision` (brief decisions) and `guardian_fact` (owner/policy evidence). It is **not** registered as `evidence`, so it can never act as an "independent quality reviewer". |
| DB role | `oge_guardian` (`scripts/create-guardian-role.ts`; password `pg/oge_guardian`, PRIVILEGED). **No membership either way** with `oge_app` / `oge_operator` (0031 asserts it, schema-invariants + `guardian-signer.test.ts` test it). No BYPASSRLS, owns nothing, no DELETE/TRUNCATE. Explicit grants: SELECT on the tables the policy reads; INSERT `brief_approvals`, `evidence_records`, `audit_events`, `account_registry`, `account_links`; UPDATE columns `creative_briefs.status`, `onboarding_steps(status,output,error)`, `onboarding_runs.account_id`, `account_links(state,evidence_id,observed_at)`. |
| Interface | `guardian/signer/service.ts` `GuardianApi` = `decideBrief`, `completeFactStep`, `attestOwnership`, `attestCrosspostPolicy`. Requests carry **identifiers only**. Thresholds (`AutonomyPolicy`), clock, provider readback deps and TTLs are fixed at construction. In-process (`GuardianService`) or over a 0600 Unix socket (`socket.ts`, zod `.strict()` request schema; `scripts/guardian-signerd.ts`). |
| Re-evaluation | `decideBrief` runs `evaluateBrief` from the DB with the Guardian's own role and signs nothing the policy does not support; the digest it signs is re-read in the same transaction. `completeFactStep` runs the plan's step with the **Guardian's** provider deps; its hint comes from the **operator-confirmed input** of assisted steps and the Guardian-written output of fact steps — never from an `output` an app session wrote (other auto-step outputs are not passed at all). `attest*` re-read the provider and refuse on a different subject/owner/`unknown`. |

### H1 — automatic brief decisions
- Signature = Ed25519 over typed claims `{typ:'oge.guardian.brief-decision.v1', tenant, brand, brief, digest, risk, checks, decidedBy}`
  (`guardian/signer/decision.ts`). `signDecision` (HMAC) is **removed**; legacy 64-hex rows can never verify.
- DB: `brief_approvals` INSERT policy = `(mode='auto' AND guardian_session()) OR (mode='human' AND operator_session())`;
  signature column is text with a `~ '^[0-9a-f]{128}$'` CHECK for auto rows (NOT VALID: old rows stay readable); `brief_guard`
  only counts auto rows with a 128-hex signature (legacy HMAC rows seeded before 0031 no longer approve anything).
- Preflight verifies the signature against the registered `guardian_decision` key of `decided_by` (constant-time not needed: public-key
  verify) **and still** requires the attested independent review of the same digest. `PreflightInput.signingKey` is accepted and ignored.

### H2 — onboarding facts
- Trigger (`onboarding_step_guard`): for keys `ownership_readback`, `health_check`, `done`/`skipped` transitions and any `output` write
  need `guardian_session()`; `skipped` for any step needs operator or guardian. `onboarding_runs` trigger: runs start `running`; `completed`
  only when every step is done/skipped **and** both fact steps are done.
- Engine: `OnboardingDeps.guardian?` — absent ⇒ fact steps wait (`guardian_unavailable`, attempts not consumed). Present ⇒ the engine claims
  the step (`running`) and asks the Guardian, which verifies "this is the claimed running step, in order", reads the provider and writes the step as `oge_guardian`.

### H3 — ownership / crosspost-policy evidence
- DB: PASS `owner`/`policy` evidence needs a 128-hex attestation (trigger `t_fact_evidence`; FAIL records stay possible).
- Verifiers (`verifyEvidenceRow`): `preflight` (account ownership; crosspost-off) and `lifecycle.ev()` require the attestation to verify against a registered
  `guardian_fact` **or** `evidence` signer. Preflight also pins ownership evidence to *this account's* subject and brand, and crosspost-off to the exact subject
  `auto_crosspost:<src>><dst>:off` (so valid evidence for another link/state is useless; `account_links.evidence_id` stays brand-updatable by design).

## What a compromised `oge_app` can and cannot do now
Cannot: insert/alter an automatic brief decision; sign one; approve a draft brief without operator or Guardian row; complete/skip/rewrite
`ownership_readback`/`health_check`; flip a run to `completed` early; create PASS owner/policy evidence without a signature from a registered key;
register its own signer (0017); reuse owner/policy evidence for another subject/link; use an old HMAC key (nothing trusts it).
Can still (honest list):
- Write the **inputs** of the brief policy that are not attested: `permission_scopes` (`approve_brief` scope), `brand_markets`, `product_claims`,
  `product_assets`, `capability_registry`, the brief text itself, `publications` (circuit-breaker input). The Guardian therefore does not treat the scope
  as an authority on its own: auto approval additionally needs ≥ N **operator** approvals (role-bound) and an **attested independent review** of the exact digest
  (registry-bound) — neither of which `oge_app` can produce. The scope/market/claim inputs are *not* hardened by this ADR (open: move them behind the operator role).
- Make the Guardian refuse (DoS) by withholding the service or manipulating provider-readback inputs only through the operator-confirmed steps.
- Brand-writable `account_links.state` / `account_registry.ownership_*` columns still exist; they are inert without attested evidence at preflight/lifecycle.
- H4 (generation job chain PLANNED→…→SUCCEEDED with fabricated outputs) and H1(3) (`planGeneration.briefId` unchecked) are **not** closed here; they need a
  remote-proof binding (provider status read by the Guardian) — see "Follow-ups".

Further residuals: the Guardian acts on whatever tenant/brand id it is sent (single-operator system; it only signs what its own DB reads support); `profile_api`, `brand_assets`,
`market_config`, `browser_workspace` and `profile_ui` verification are still app-completed (forgeable by a brand session; `profile_ui` still needs the operator confirmation);
`READY_FOR_PILOT` `policy` evidence (lifecycle) has no automatic Guardian producer and needs a registered reviewer key; briefs auto-approved under the old HMAC now deny at
preflight until an operator approves them; the 0031 down migration was written but never executed; an unconfigured/unreachable Guardian keeps fact steps pending without consuming attempts.

## What still needs the admin keychain (and why the boundary is nominal until then)
`daten/secure/oge-admin.keychain-db` does not exist in this installation. Until the user creates it and runs `scripts/admin-keychain-migrate.ts`, `pg/oge_guardian`,
`pg/oge_operator`, `pg/oge_owner` and `guardian/decision-signer` live in the **login keychain, readable by any process of the same macOS user** (ADR-018 M2). A
compromised agent with a shell can then read `pg/oge_guardian` and **be** the Guardian. The DB/key separation is real against a compromised *oge_app SQL session / the
app process's own code paths*, not against same-uid shell access. Real separation = admin keychain (locked, own password) + running `guardian-signerd` as a separate OS
account or at least a separate launchd job that is the only reader of the Guardian items.

## Operating steps (user)
1. Create the admin keychain (see `scripts/admin-keychain-migrate.ts` header), run the migrate script (now also moves `pg/oge_guardian`, `guardian/decision-signer`).
2. `pnpm tsx scripts/create-guardian-role.ts` (done for this cluster on 2026-11-29; idempotent) then `pnpm migrate` for `oge_dev` (0031).
3. `pnpm tsx scripts/register-guardian.ts <tenantId>` per tenant (generates the key once; `--reuse` for further tenants).
4. Runtime wiring (other agent): worker/API build `OnboardingDeps.guardian = new GuardianClient(<socket>)`; start `scripts/guardian-signerd.ts` and bind real provider
   readbacks (`GuardianProviderDeps`: `readbackAccount`, `health`, `readCrosspostSetting`) **inside the Guardian process** (provider credentials for readbacks belong to the Guardian, not to `oge_app`).
   Auto brief approval callers use `autoApproveBrief(guardian, scope, briefId)`.

## Status labels
H1/H2/H3 mechanisms: LOCAL_VERIFIED (real PG, real Ed25519, in-process and socket transport). Provider readbacks (ownership, health, crosspost) exist only as fakes: no
`SANDBOX_VERIFIED` claim until real adapters are bound (blocker B4).

## Follow-ups
- Bind the Guardian to read generation job status from the provider and become the only writer of `SUCCEEDED`/`actual_minor` (H4) and gate `planGeneration` on an approved brief (H1(3)).
- Move `approve_brief` scopes, `brand_markets` VALIDATED and `product_claims.allowed_for_marketing` behind the operator role.
- Bind attestations to a record id / add revocation (M5).
