# ADR-020 — Directive 003 remediation decisions (2026-11-28)

1. **Credential separation (C1b).** Login keychain items are readable by any same-uid process (verified). Privileged DB roles and
   Guardian keys move to a separate, password-protected, auto-locking admin keychain on the SSD (operator creates it; OGE copies and
   verifies, never deletes). App runtime keeps only `pg/oge_app`.
2. **Evidence attestation (H2).** Independent QA/rights evidence is HMAC-attested with a Guardian evidence key; the publish gate and the
   Prompt Lab accept only attested evidence.
3. **Brief autonomy, staged.** Stage 0: operator approves (calibration). Stage 1: per brand, after an explicit `approve_brief` scope
   and ≥10 clean human-approved briefs, LOW-risk briefs with an attested independent review of that exact brief are approved by a
   signed Guardian decision; high-risk language, unverified claim terms, missing original product evidence, unvalidated markets or
   missing capability always go to the operator. The gate re-verifies the signature against the current content digest.
4. **AI disclosure on request-only platforms.** The label is always requested. Automatic completion requires a VALIDATED verification
   route (≥5 consecutive pilot checks agreeing with human confirmation, per tenant/platform/API version/policy version); a single
   disagreement suspends it; login walls/redirects/absent labels → exception review. Live pilot needs B4. Own-brand promotion and paid
   partnership remain separate flags (paid partnership on FB Reels is denied — no API field).
5. **Prompt Lab evidence.** Only runs with registered outputs (machine metrics) or attested QA verdicts matching the outcome count;
   costs from settled ledger reservations; promotion needs a significant improvement (95% CI) and Wilson non-inferiority on success;
   activation uses DB-measured views / attributed orders of verified publications — no caller-supplied numbers.
6. **Vision QA on Mac.** OpenCV 5.1 + MediaPipe 1.2.3 (Apache-2.0, CPU, 294 MB venv on SSD, three small models with pinned hashes).
   Rejected for now: torch-based DINO/CLIP stacks (GB-scale, MPS support to be benchmarked separately). Anatomy screening measured
   against model review: precision 0.91, recall 0.72 → screening only.
7. **Shopify.** Orders only from verified webhooks or authenticated Admin reconciliation (both via the inbox); out-of-order updates
   ignored by Shopify `updated_at`; costs NULL until real cost data exists (profit NULL).
8. **Disk incident.** Probable cause: swap growth (12 GB, two new swapfiles that day) + pending macOS update snapshots on a disk with
   ~2.5 GB free. OGE writes temp data only to the SSD and records `systemHealth()` before heavy jobs.
