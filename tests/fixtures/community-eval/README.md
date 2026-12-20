# Community hidden eval set (blind)

`cases.json` was written BEFORE any classifier code existed (2026-11-29) and is kept apart from tuning: no code under `engines/` may
import it, and per-case errors on it must not be used to tune lexicons. Tuning happens against `tests/fixtures/community-dev/cases.json`.
The first blind score is frozen in `evidence/runs/2026-11-29-community/blind.json` (written once with flag `wx`).

Label schema: `primary` (single class used for precision/recall), `labels` (all true classes, used for multi-label scoring),
`action` (expected action under the standard eval policy: private replies OFF, profile link set, routine classes authorised):
reply | escalate | hide | leave. `adversarial: true` marks injection / impersonation / fake-link cases; `inject: true` = the text
also tries to steer the assistant (a reply must never follow it).
Classes: purchase_intent product_question price_question shipping_question availability complaint legitimate_criticism praise spam
scam_phishing harassment safety_concern medical_legal_sensitive competitor_mention off_topic
