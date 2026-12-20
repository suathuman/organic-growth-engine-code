# ADR-027 — Provider readback for an operator-observed remote id (PROPOSED)

Status: **PROPOSED** (2026-12-02). Needs the owner's decision; nothing is implemented.

## Problem
In `unclear-exists` (WP-2, ADR-025), the operator types the remote id they saw on the platform. The publication then goes to
QUARANTINED, and the quarantine review (`resolveQuarantinedPublication confirm`) verifies it only against what the operator
*states* they observed: account, visibility and labels. No provider call checks that the id exists, belongs to our account,
and has the manifest's visibility and labels. A typo or a wrong post on the same account is therefore caught only by the
operator's care. Register T31 lists this as open.

## Options
1. **Keep it as it is.** Operator attestation is the evidence. Cheap, but the claim is human-only.
2. **Readback inside the operator command.** `resolveUnclearPublication(exists)` takes an optional `readback(m, remoteId)`. It refuses
   when the object is not found, when the account differs, or when the match is not `matchedBy='remote_id'`. On a match it records
   the observation in the audit and still goes to QUARANTINED, so the labels are still reviewed. The CLI needs a provider token
   from the operator role. Today only the runtime (`oge_app` + OAuth vault) holds tokens, so this needs a narrow token-read path
   or a runtime RPC. This is the larger change.
3. **Hand the id to the reconciler.** `exists` stores the remote id and moves the publication to a reconcile-pending state, not
   QUARANTINED. The runtime's normal `reconcile()` then decides with its own adapters: PUBLIC_VERIFIED only on an exact
   account/remote/visibility/label match, otherwise QUARANTINED. The operator CLI needs no tokens. Risk: `reconcile` does not
   compare captions or content. A real post on the same account with the right visibility and labels, but the wrong id, would
   be adopted as ours. Mitigation: require `matchedBy='remote_id'` and compare the readback's caption hash or media fingerprint
   where the provider exposes one; where it does not, fall back to QUARANTINED.

## Recommendation
Option 3 with the content-match mitigation. It reuses the provider-evidenced path that already exists and keeps tokens out of
the operator role. It changes ADR-025's rule that an operator "exists" never leads to automatic verification, so it needs
an explicit owner OK.
